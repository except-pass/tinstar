import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveFfmpegBinary } from '../../producer/ffmpegRunner'
import {
  createReadOnlyEvidenceOpener,
  MAX_RECORDING_BYTES,
} from '../opener'
import { detectSpeechMemoryLimiter } from '../../producer/ffmpegRunner'
import {
  chooseRecordingTimes,
  extractRecordingStills,
  formatRecordingTime,
  recordingStillEvidenceId,
  transcribeRecordingSpeech,
} from '../recordingStills'
import { reviewSinglePacket, type ModelVerdictDraftInput } from '../runner'
import type { ReviewPacket } from '../../../../shared/reviewPacket'

const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const tempDirs: string[] = []
const sourceAvailability = { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false }

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'inspector-recording-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makePacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-100',
    card_title: 'Demo review item',
    review_cycle_id: 'rc-100-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-100-a', url: null },
    packet_version: 'pkt-1',
    assembled_at: '2026-12-20T12:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [
      {
        criterion_id: 'AC-01',
        outcome: {
          given: 'Card criteria exist',
          when: 'Independent review inspects proof',
          expect: 'Primary flow works',
          fails_if: 'Primary flow fails',
        },
        method: 'independent_check',
        setup: {
          environment: 'isolated-ci',
          role: 'inspector',
          data: 'sample',
          equipment: 'read-only check',
          steps: ['Inspect proof'],
        },
        proof_required: 'Independent evidence on rev-100-a',
        reviewer: 'inspector:gpt-6.3-astra',
        owner_reserved: null,
        release_checks: [],
      },
    ],
    evidence: [],
    findings: [],
    recommendation: {
      action: 'gathering',
      destination: null,
      eligible: false,
      blockers: [],
      remaining_question: null,
      intent: 'Pending review',
      unmet_criterion_ids: ['AC-01'],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    ...overrides,
  }
}

function makeDraft(overrides: Partial<ModelVerdictDraftInput> = {}): ModelVerdictDraftInput {
  return {
    falsifying_tests: [
      {
        criterion_id: 'AC-01',
        hypothesis: 'Check primary flow',
        check_attempted: 'Inspected opened evidence',
        result: 'missing_proof',
        evidence_ids: [],
        note: 'Pending proof',
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'unknown',
        basis: 'reported',
        evidence_ids: [],
        opened_proof: null,
        needs_browser: false,
        disclosed: 'none',
        waiver_source: null,
        follow_up_card: null,
        follow_up_status: null,
        remaining_gap: null,
        note: 'Pending',
      },
    ],
    omitted_criteria_caught: [],
    proposed_action: 'gathering',
    doubt: true,
    open_question: 'Need proof',
    needs_release: false,
    short_reason: 'Need proof',
    exact_consequence: 'Hold',
    key_question: 'Need proof',
    proposed_next_action: 'gathering',
    playbook_refs_used: [],
    prompt_injection_detected: false,
    ...overrides,
  }
}

function writeColorRecording(
  outputPath: string,
  segments: Array<{ color: string; seconds: number }>,
  size = '320x240',
): void {
  const ffmpeg = resolveFfmpegBinary()
  const args = ['-y']
  for (const segment of segments) {
    args.push('-f', 'lavfi', '-i', `color=c=${segment.color}:s=${size}:d=${segment.seconds}`)
  }
  if (segments.length === 1) {
    args.push('-pix_fmt', 'yuv420p', outputPath)
  } else {
    args.push(
      '-filter_complex',
      `concat=n=${segments.length}:v=1:a=0`,
      '-pix_fmt',
      'yuv420p',
      outputPath,
    )
  }
  execFileSync(ffmpeg, args, { stdio: 'ignore' })
}

function recordingRead(dir: string) {
  return { lockFilePath: join(dir, 'media.lock') }
}

describe('Inspector recording stills', () => {
  it('extracts first, last, and scene-change pictures from a tiny recording, keeps width at most 1280, and drops near-identical neighbours', async () => {
    const dir = makeTempDir()
    const recordingPath = join(dir, 'clip.mp4')
    writeColorRecording(recordingPath, [
      { color: 'red', seconds: 3 },
      { color: 'blue', seconds: 3 },
      { color: 'green', seconds: 3 },
    ], '1600x900')

    const stills = await extractRecordingStills({
      recordingPath,
      outputDir: join(dir, 'stills'),
      ...recordingRead(dir),
    })

    expect(stills.length).toBeGreaterThanOrEqual(3)
    expect(stills.length).toBeLessThanOrEqual(12)
    expect(stills[0]!.timeS).toBeLessThan(1)
    expect(stills[stills.length - 1]!.timeS).toBeGreaterThan(8)
    expect(stills.some(still => still.timeS >= 2.5 && still.timeS <= 3.5)).toBe(true)
    expect(stills.some(still => still.timeS >= 5.5 && still.timeS <= 6.5)).toBe(true)
    for (const still of stills) {
      expect(still.width).toBeGreaterThan(0)
      expect(still.width).toBeLessThanOrEqual(1280)
      expect(existsSync(still.path)).toBe(true)
    }
    for (let i = 1; i < stills.length; i++) {
      expect(stills[i]!.timeS).toBeGreaterThan(stills[i - 1]!.timeS)
    }
  })

  it('fills gaps so at most about 8 seconds pass without a chosen picture', () => {
    const times = chooseRecordingTimes({ durationS: 18, sceneTimes: [], maxPictures: 12 })
    expect(times[0]).toBe(0)
    expect(times[times.length - 1]!).toBeGreaterThan(16)
    for (let i = 1; i < times.length; i++) {
      expect(times[i]! - times[i - 1]!).toBeLessThanOrEqual(8.05)
    }
  })

  it('spreads capped pictures across a long recording even when scene changes bunch at the start', () => {
    const even = chooseRecordingTimes({ durationS: 165, sceneTimes: [], maxPictures: 12 })
    expect(even).toHaveLength(12)
    expect(even[0]).toBe(0)
    expect(even[even.length - 1]!).toBeGreaterThan(164)
    for (let i = 1; i < even.length; i++) {
      expect(even[i]! - even[i - 1]!).toBeLessThanOrEqual(21)
    }

    const bunchedScenes = Array.from({ length: 20 }, (_, idx) => 1 + idx * 1.4)
    const spread = chooseRecordingTimes({ durationS: 165, sceneTimes: bunchedScenes, maxPictures: 12 })
    expect(spread).toHaveLength(12)
    expect(spread[0]).toBe(0)
    expect(spread[spread.length - 1]!).toBeGreaterThan(164)
    expect(spread.some(timeS => timeS > 30)).toBe(true)
    for (let i = 1; i < spread.length; i++) {
      expect(spread[i]! - spread[i - 1]!).toBeLessThanOrEqual(21)
    }
  })

  it('reads a webm recording as well as mp4', async () => {
    const dir = makeTempDir()
    const recordingPath = join(dir, 'clip.webm')
    writeColorRecording(recordingPath, [
      { color: 'red', seconds: 2 },
      { color: 'blue', seconds: 2 },
    ])
    const stills = await extractRecordingStills({
      recordingPath,
      outputDir: join(dir, 'stills'),
      ...recordingRead(dir),
    })
    expect(stills.length).toBeGreaterThanOrEqual(2)
    expect(stills[0]!.timeS).toBeLessThan(1)
  })
})

describe('Inspector recording speech', () => {
  it('uses a real-memory limiter for speech and names the short reason when speech fails', async () => {
    const limiter = detectSpeechMemoryLimiter()
    expect(limiter).toBeTruthy()
    const wrapped = limiter!('speech-cmd', ['clip.mp4'])
    if (wrapped.kind === 'systemd-run') {
      expect(wrapped.args).toContain('MemoryMax=2G')
      expect(wrapped.args).toContain('MemorySwapMax=0')
    } else {
      expect(wrapped.kind).toBe('prlimit')
    }

    const dir = makeTempDir()
    const speechPath = join(dir, 'failing-speech')
    writeFileSync(speechPath, `#!/usr/bin/env node
process.stderr.write('std::bad_alloc')
process.exit(1)
`)
    chmodSync(speechPath, 0o755)
    const spoken = await transcribeRecordingSpeech({
      recordingPath: join(dir, 'clip.mp4'),
      speechCommand: speechPath,
      ...recordingRead(dir),
    })
    expect(spoken.lines).toEqual([])
    expect(spoken.notice).toContain('the words were not written down')
    expect(spoken.notice).toContain('std::bad_alloc')
  })
})

describe('Inspector recording opener', () => {
  it('opens recording pictures for the judge, keeps named stills, and cites a real opened time', async () => {
    const dir = makeTempDir()
    const clipPath = join(dir, 'session.mp4')
    writeColorRecording(clipPath, [
      { color: 'red', seconds: 2 },
      { color: 'blue', seconds: 2 },
    ])
    const clipBytes = statSync(clipPath).size
    const speechPath = join(dir, 'fake-speech')
    writeFileSync(speechPath, `#!/usr/bin/env node
process.stdout.write(JSON.stringify([{ start: 0.4, end: 1.1, text: "ready on the demo screen" }]))
`)
    chmodSync(speechPath, 0o755)

    const pictures = [
      { id: '11', filename: 'named-still.png', mime_type: 'image/png', size: VALID_PNG.length, created_at: '2026-12-20T10:00:00Z' },
      { id: '12', filename: 'later-still.png', mime_type: 'image/png', size: VALID_PNG.length, created_at: '2026-12-21T10:00:00Z' },
    ]
    const recordings = [
      { id: '90', filename: 'session.mp4', mime_type: 'video/mp4', size: clipBytes, created_at: '2026-12-22T10:00:00Z' },
    ]

    let seenPrompt = ''
    let seenImages: Array<{ filename: string; evidenceId: string }> = []
    const verdict = await reviewSinglePacket(
      {
        packet: makePacket({
          card_key: 'DEMO-610',
          plan: [{
            ...makePacket().plan[0]!,
            outcome: { given: 'g', when: 'w', expect: 'Check named-still.png and the recording', fails_if: 'f' },
          }],
        }),
        cardId: 'jira:demo:1:610',
      },
      {
        independentCheck: createReadOnlyEvidenceOpener({
          attachmentReader: {
            list: async () => [...recordings, ...pictures],
            download: async () => VALID_PNG,
            downloadToFile: async (_cardId, attachmentId, _maxBytes, destPath) => {
              if (attachmentId !== '90') throw new Error('unexpected recording download')
              copyFileSync(clipPath, destPath)
              return clipBytes
            },
          },
          recordingRead: { ...recordingRead(dir), speechCommand: speechPath },
          serverUrl: 'https://board.example.test',
        }),
        invokeModel: async ({ prompt, images }) => {
          seenPrompt = prompt
          seenImages = (images ?? []).map(image => ({ filename: image.filename, evidenceId: image.evidenceId }))
          const opened = (images ?? []).find(image => image.filename.startsWith('recording session.mp4, at '))
          return makeDraft({
            findings: [{
              criterion_id: 'AC-01',
              state: 'unknown',
              basis: 'independent',
              evidence_ids: opened ? [opened.evidenceId] : [],
              opened_proof: opened ? opened.filename : null,
              needs_browser: false,
              disclosed: 'none',
              waiver_source: null,
              follow_up_card: null,
              follow_up_status: null,
              remaining_gap: 'Need the rest of the clip',
              note: opened ? `Saw ${opened.filename}` : 'No recording picture',
            }],
          })
        },
      },
    )

    expect(seenImages[0]?.filename).toBe('named-still.png')
    const recordingImages = seenImages.filter(image => image.filename.startsWith('recording session.mp4, at '))
    expect(recordingImages.length).toBeGreaterThan(0)
    expect(seenPrompt).toContain('recording session.mp4, at ')
    expect(seenPrompt).toContain('These pictures come from attached recordings, in time order.')
    expect(seenPrompt).toContain('written down by a program, small mistakes possible')
    expect(seenPrompt).toContain('ready on the demo screen')
    expect(seenPrompt).toContain('Movement between two pictures was not seen.')
    expect(seenPrompt).not.toContain('this Inspector cannot watch recordings')

    const cited = verdict.findings[0]?.evidence_ids[0]
    expect(cited).toBeTruthy()
    const citedImage = recordingImages.find(image => image.evidenceId === cited)
    expect(citedImage).toBeTruthy()
    expect(citedImage!.filename).toMatch(/^recording session\.mp4, at \d+:\d{2}$/)
    expect(verdict.findings[0]?.note).toContain(citedImage!.filename)
  })

  it('does not treat a finding time as proof unless that recording picture was opened', async () => {
    const dir = makeTempDir()
    const clipPath = join(dir, 'session.mp4')
    writeColorRecording(clipPath, [{ color: 'red', seconds: 2 }, { color: 'blue', seconds: 2 }])
    const clipBytes = statSync(clipPath).size
    const fakeId = recordingStillEvidenceId('90', 99)

    const verdict = await reviewSinglePacket(
      { packet: makePacket({ card_key: 'DEMO-611' }), cardId: 'jira:demo:1:611' },
      {
        independentCheck: createReadOnlyEvidenceOpener({
          attachmentReader: {
            list: async () => [{ id: '90', filename: 'session.mp4', mime_type: 'video/mp4', size: clipBytes, created_at: '2026-12-22T10:00:00Z' }],
            download: async () => VALID_PNG,
            downloadToFile: async (_cardId, _attachmentId, _maxBytes, destPath) => {
              copyFileSync(clipPath, destPath)
              return clipBytes
            },
          },
          recordingRead: { ...recordingRead(dir), speechCommand: null },
        }),
        invokeModel: async () => makeDraft({
          findings: [{
            criterion_id: 'AC-01',
            state: 'pass',
            basis: 'independent',
            evidence_ids: [fakeId],
            opened_proof: 'recording session.mp4, at 1:39',
            needs_browser: false,
            disclosed: 'none',
            waiver_source: null,
            follow_up_card: null,
            follow_up_status: null,
            remaining_gap: null,
            note: 'Claimed a time that was never opened',
          }],
          falsifying_tests: [{
            criterion_id: 'AC-01',
            hypothesis: 'Check primary flow',
            check_attempted: 'Looked at a missing second',
            result: 'confirmed_true',
            evidence_ids: [fakeId],
            note: 'claimed',
          }],
          proposed_action: 'accept',
          doubt: false,
          open_question: null,
          key_question: null,
        }),
      },
    )

    expect(verdict.findings[0]?.state).not.toBe('pass')
    expect(verdict.findings[0]?.note).toMatch(/not opened independently|missing_proof|pass stopped/i)
  })

  it('names an unreadable recording, a recording over the limit, missing ffmpeg, and keeps the review going', async () => {
    const dir = makeTempDir()
    const opener = createReadOnlyEvidenceOpener({
      attachmentReader: {
        list: async () => [
          { id: '1', filename: 'broken.mp4', mime_type: 'video/mp4', size: 12, created_at: '2026-12-22T12:00:00Z' },
          { id: '2', filename: 'huge.mov', mime_type: 'video/quicktime', size: MAX_RECORDING_BYTES + 1, created_at: '2026-12-22T11:00:00Z' },
        ],
        download: async () => {
          throw new Error('pictures are not part of this case')
        },
        downloadToFile: async (_cardId, attachmentId, _maxBytes, destPath) => {
          if (attachmentId === '1') {
            writeFileSync(destPath, 'not-a-recording')
            return 15
          }
          throw new Error('should not download oversized recording')
        },
      },
      recordingRead: recordingRead(dir),
    })
    const opened = await opener({
      packet: makePacket({ card_key: 'DEMO-612' }),
      cardId: 'jira:demo:1:612',
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: null,
      sourceAvailability,
      tempDir: dir,
    })
    expect(opened?.openedImages ?? []).toHaveLength(0)
    expect(opened?.unavailableSources.some(item => item.reason.includes('Recording broken.mp4 was not opened'))).toBe(true)
    expect(opened?.unavailableSources.some(item => item.reason.includes('Recording huge.mov was not opened') && item.reason.includes('25 MB'))).toBe(true)
    expect(opened?.recordingNotes).toContain('Recording broken.mp4 was not opened')
    expect(opened?.recordingNotes).toContain('the words were not written down')

    const noFfmpeg = await createReadOnlyEvidenceOpener({
      attachmentReader: {
        list: async () => [{ id: '3', filename: 'clip.webm', mime_type: 'video/webm', size: 20, created_at: '2026-12-22T12:00:00Z' }],
        download: async () => {
          throw new Error('pictures are not part of this case')
        },
        downloadToFile: async (_cardId, _attachmentId, _maxBytes, destPath) => {
          const header = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00])
          writeFileSync(destPath, header)
          return header.byteLength
        },
      },
      recordingRead: { ...recordingRead(dir), ffmpegBinary: join(dir, 'missing-ffmpeg') },
    })({
      packet: makePacket({ card_key: 'DEMO-613' }),
      cardId: 'jira:demo:1:613',
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: null,
      sourceAvailability,
      tempDir: dir,
    })
    expect(noFfmpeg?.unavailableSources.some(item => item.reason.includes('ffmpeg is not available'))).toBe(true)
    expect(noFfmpeg?.recordingNotes).toContain('ffmpeg is not available')
  })

  it('lets two recordings share the remaining picture budget after named stills keep their place', async () => {
    const dir = makeTempDir()
    const firstPath = join(dir, 'one.mp4')
    const secondPath = join(dir, 'two.mp4')
    writeColorRecording(firstPath, [{ color: 'red', seconds: 2 }, { color: 'blue', seconds: 2 }])
    writeColorRecording(secondPath, [{ color: 'green', seconds: 2 }, { color: 'white', seconds: 2 }])
    const firstBytes = statSync(firstPath).size
    const secondBytes = statSync(secondPath).size
    const named = Array.from({ length: 22 }, (_, idx) => ({
      id: String(100 + idx),
      filename: `named-${idx}.png`,
      mime_type: 'image/png',
      size: VALID_PNG.length,
      created_at: `2026-12-20T10:${String(idx).padStart(2, '0')}:00Z`,
    }))
    const packet = makePacket({
      card_key: 'DEMO-614',
      plan: [{
        ...makePacket().plan[0]!,
        outcome: {
          given: 'g',
          when: 'w',
          expect: named.map(item => item.filename).join(' '),
          fails_if: 'f',
        },
      }],
    })
    const opened = await createReadOnlyEvidenceOpener({
      attachmentReader: {
        list: async () => [
          { id: '201', filename: 'one.mp4', mime_type: 'video/mp4', size: firstBytes, created_at: '2026-12-22T12:00:00Z' },
          { id: '202', filename: 'two.mp4', mime_type: 'video/mp4', size: secondBytes, created_at: '2026-12-22T11:00:00Z' },
          ...named,
        ],
        download: async () => VALID_PNG,
        downloadToFile: async (_cardId, attachmentId, _maxBytes, destPath) => {
          if (attachmentId === '201') {
            copyFileSync(firstPath, destPath)
            return firstBytes
          }
          if (attachmentId === '202') {
            copyFileSync(secondPath, destPath)
            return secondBytes
          }
          throw new Error('unexpected recording download')
        },
      },
      recordingRead: { ...recordingRead(dir), speechCommand: null },
    })({
      packet,
      cardId: 'jira:demo:1:614',
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: null,
      sourceAvailability,
      tempDir: dir,
    })

    const stills = (opened?.openedImages ?? []).filter(image => !image.filename.startsWith('recording '))
    const recordingPictures = (opened?.openedImages ?? []).filter(image => image.filename.startsWith('recording '))
    expect(stills).toHaveLength(22)
    expect(new Set(stills.map(image => image.filename))).toEqual(new Set(named.map(item => item.filename)))
    expect((opened?.openedImages ?? []).slice(0, 22).every(image => !image.filename.startsWith('recording '))).toBe(true)
    expect(recordingPictures.length).toBeGreaterThan(0)
    expect(recordingPictures.length).toBeLessThanOrEqual(2)
    expect((opened?.openedImages ?? []).length).toBeLessThanOrEqual(24)
    expect(opened?.recordingNotes).toContain('recording one.mp4, at ')
  })
})

describe('recording time labels', () => {
  it('formats seconds as m:ss', () => {
    expect(formatRecordingTime(0)).toBe('0:00')
    expect(formatRecordingTime(3.9)).toBe('0:03')
    expect(formatRecordingTime(75)).toBe('1:15')
  })
})
