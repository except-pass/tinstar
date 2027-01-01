import type { PresentationBlock } from '../presentation'

export type QueueGroup = 'needs_input' | 'recommended' | 'gathering' | 'skipped'
export type SourceState = 'available' | 'missing' | 'stale' | 'closed'
export type ActionResult = 'accepted' | 'skipped' | 'failed' | 'uncertain'
export type SnipState = 'preparing' | 'ready' | 'fallback'

export interface QueueCard {
  metadata?: import('../../shared/tinsnipsApi').ReviewQueueMeta & { touched?: string | null }
  id: string
  area: string
  title: string
  line?: string
  preparedTitle: string | null
  ownerNote?: CardDetail['ownerNote']
  fallbackLine?: string | null
  group: QueueGroup
  cardUrl: string | null
  readReason: string | null
  held: boolean
  skipId?: string
  commentMarks?: CardDetail['commentMarks']
  evidenceRequested: boolean
  destination: string | null
  batchEligible: boolean
  poster: string | null
  textVersion?: string
  snipVersion?: string
  resultVersion?: string
  verdictAt?: string | null
  ownerQuestion?: string | null
  ownerReserved?: boolean
  hasRemarks?: boolean
  reviewCycleId?: string | null
  packetVersion: string | null
  liveActionAllowed: boolean
  topic?: string | null
  topicName?: string | null
  hasClip?: boolean
  snipReadyAt?: string
  snipStep?: string
  snipState?: SnipState | null
  shortReading?: boolean
}

export interface TopicCard {
  id: string
  title: string
  line: string
  destination: 'Done' | 'Waiting for Prod Release'
  cardUrl: string | null
  liveActionAllowed: boolean
  reviewCycleId?: string | null
  packetVersion: string | null
  textVersion?: string
  snipVersion?: string
  resultVersion?: string
  commentMarks?: CardDetail['commentMarks']
  verdictAt?: string | null
  ownerQuestion?: string | null
  purpose?: 'topic' | 'batch'
}

export interface TopicGroup {
  name: string
  cards: TopicCard[]
  /** Set while the server still reads cards of this topic. */
  reading?: { left: number; total: number }
}

export interface QueueAnswer {
  reviewerId?: string
  manualSnips?: boolean
  pendingRemakes?: { id: string; requestId: string; snipReadyAt?: string; snipStep?: string }[]
  snapshotId: string
  takenAt?: string
  complete?: boolean
  sample: boolean
  liveActionsEnabled: boolean
  liveActionsNotice: string | null
  coverageReason?: string | null
  ageMs?: number
  refreshing?: boolean
  topicsReading?: { done: number; total: number }
  topicUnread?: { id: string; title: string }[]
  counts: {
    waiting?: number
    needs: number
    recommended: number
    gathering: number
  }
  cards: QueueCard[]
  topics: TopicGroup[]
  takenOut?: QueueCard[]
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
  /** What Inspector opened or read for this check. */
  proof: ContextLink[]
}

export interface TimedText {
  startS: number
  endS: number
  text: string
}

export interface ChapterView {
  originalSrc: string | null
  clipSrc: string | null
  width?: number | null
  height?: number | null
  durationS: number
  decisiveMoment: string | null
  id: string
  title: string
  startS: number
  originalStartS: number | null
  originalEndS: number | null
  originalOffsetS: number
  stills?: Array<{ src: string; label: string; width?: number | null; height?: number | null }>
  poster: string | null
  fallbackText: string | null
  narrated: boolean
  criterionIds: string[]
  captions: TimedText[]
  narrationCues: TimedText[]
  cleanMedia?: boolean
  silentStretches: Array<{ startS: number; endS: number; reason: string }>
  blocks: PresentationBlock[]
}

export interface MediaView {
  kind: 'video' | 'image' | 'none'
  originalSrc: string | null
  clipSrc: string | null
  width?: number | null
  height?: number | null
  label: string
  caption: string | null
  sourceState: SourceState
  sourceNote: string | null
  chapterUnavailable: boolean
}

export interface FindingView {
  form: 'recommend' | 'unverified'
  recommendation: string
  tone: 'mint' | 'gold'
  observation: string
  unverifiedNote: string | null
  remainingQuestion: string | null
  reservedQuestion?: string | null
  /** On a card that goes back: what the worker has to do. Not a question to the owner. */
  toFix: string | null
  /** What the question is about. Empty when the question says it all. */
  questionDetails: string[]
  whatWasDone: string | null
  approved: { text: string; day: string | null } | null
  openPoints: string[]
  questionIncomplete: boolean
  nextStep: string | null
  testGap: string | null
  requestNote: string | null
}

export interface ReviewRunView {
  state: 'idle' | 'running' | 'succeeded' | 'failed' | 'quota_exhausted'
  message: string | null
}

export interface CardDetail {
  liveActionsNotice?: string | null
  clipSha256?: string | null
  id: string
  topicName?: string | null
  line?: string | null
  area: string
  title: string
  preparedTitle: string | null
  fallbackLine?: string | null
  readAt: string | null
  hold: string | null
  destination: string | null
  batchEligible: boolean
  workItem: ContextLink | null
  cardLink: ContextLink
  related: ContextLink[]
  gathering: boolean
  fromCard: string | null
  problem: string
  askedFor: string
  ownerNote: { askedFor: string; got: string; lookingAt?: string | null; notPerfect: string | null; question: string; more: string } | null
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
  textVersion?: string
  snipVersion?: string
  resultVersion?: string
  verdictAt?: string | null
  ownerQuestion?: string | null
  packetVersion: string
  revision?: string
  approvalText?: string | null
  approvalBlocker?: string | null
  stale?: boolean
  commentMarks?: import('../../shared/reviewPacket').CommentMark[]
  reviewCycleId: string
  snipState?: SnipState | null
  secondLookRemark?: string | null
  shortReading?: boolean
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
  recordedAt?: string
}
