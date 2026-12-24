import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createReadOnlyEvidenceOpener, defaultPullReader } from '../opener'
import type { ReviewPacket } from '../../../../shared/reviewPacket'

const FILES = ['src/alpha.ts', 'src/beta.ts', 'docs/guide.md'] as const

function makeFileDiff(path: string, bodyChars: number): string {
  const body = `+${'x'.repeat(Math.max(1, bodyChars - 1))}`
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,1 +1,2 @@',
    ' keep',
    body,
  ].join('\n')
}

function makeMultiFileDiff(lastFileChars = 1_800): string {
  return [
    makeFileDiff(FILES[0], 1_800),
    makeFileDiff(FILES[1], 1_800),
    makeFileDiff(FILES[2], lastFileChars),
  ].join('\n')
}

function quoteAxiDiff(raw: string, limit = 4_000): string {
  const clipped = raw.length > limit ? raw.slice(0, limit) : raw
  const escaped = clipped.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
  return [
    'pr_diff:',
    '  number: 42',
    `  diff: "${escaped}"`,
    raw.length > limit ? '  truncated: true' : null,
  ].filter(Boolean).join('\n') + '\n'
}

function makePacket(): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-42',
    card_title: 'Read the pull request change',
    review_cycle_id: 'rc-42-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-42-a', url: null },
    packet_version: 'pkt-42',
    assembled_at: '2026-12-20T12:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [{
      criterion_id: 'AC-01',
      outcome: {
        given: 'A pull request is linked',
        when: 'The Inspector opens the change',
        expect: 'Every changed file is named',
        fails_if: 'The changed-file list is empty',
      },
      method: 'independent_check',
      setup: {
        environment: 'isolated-ci',
        role: 'inspector',
        data: 'sample',
        equipment: 'read-only check',
        steps: ['Open the pull request'],
      },
      proof_required: 'Opened pull request change',
      reviewer: 'inspector',
      owner_reserved: null,
      release_checks: [],
    }],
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
  }
}

function installFakeGithub(options: {
  rawDiff?: string | null
  axiDiff?: string
  files?: Array<{ path: string }>
  changedFiles?: number
  diffFails?: boolean
  viewFails?: boolean
  paginatedPaths?: string[]
}): { dir: string; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'inspector-gh-'))
  const rawDiff = options.rawDiff ?? makeMultiFileDiff()
  const axiDiff = options.axiDiff ?? quoteAxiDiff(rawDiff)
  const files = options.files ?? FILES.map(path => ({ path }))
  const changedFiles = options.changedFiles ?? files.length
  const gh = `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ')
if (args.startsWith('api --paginate repos/demo/app/pulls/42/files') && ${!!options.paginatedPaths}) {
  process.stdout.write(${JSON.stringify(options.paginatedPaths?.map(path => JSON.stringify(path)).join('\n'))})
  process.exit(0)
}
if (args.startsWith('pr diff')) {
  if (${options.diffFails ? 'true' : 'false'}) {
    process.stderr.write('HTTP 406: Sorry, the diff is taking too long to generate.\\n')
    process.exit(1)
  }
  process.stdout.write(${JSON.stringify(rawDiff)})
} else if (args.includes('--json')) {
  process.stdout.write(JSON.stringify({
    mergeCommit: null,
    mergedAt: null,
    headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    mergedBy: null,
    files: ${JSON.stringify(files)},
    changedFiles: ${changedFiles},
  }))
  process.exit(0)
} else {
  process.stderr.write('unexpected gh ' + args + '\\n')
  process.exit(1)
}
`
  const axi = `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ')
if (args.startsWith('pr view')) {
  if (${options.viewFails ? 'true' : 'false'}) {
    process.stderr.write('overview read failed\\n')
    process.exit(1)
  }
  process.stdout.write('pull_request:\\n  number: 42\\n  title: "Sample change"\\n  body: "Complete body"\\n')
  process.exit(0)
}
if (args.startsWith('pr checks')) {
  process.stdout.write('summary: "1 passed, 0 failed, 1 total"\\nchecks[1]{name,conclusion}:\\n  typecheck-and-test,pass\\n')
  process.exit(0)
}
if (args.startsWith('pr diff')) {
  process.stdout.write(${JSON.stringify(axiDiff)})
  process.exit(0)
}
process.stderr.write('unexpected gh-axi ' + args + '\\n')
process.exit(1)
`
  writeFileSync(join(dir, 'gh'), gh)
  writeFileSync(join(dir, 'gh-axi'), axi)
  chmodSync(join(dir, 'gh'), 0o755)
  chmodSync(join(dir, 'gh-axi'), 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${dir}:${previous ?? ''}`
  return {
    dir,
    restore: () => { process.env.PATH = previous },
  }
}

describe('Inspector pull request reader', () => {
  const restores: Array<() => void> = []
  afterEach(() => {
    while (restores.length) restores.pop()?.()
  })

  it('reads a multi-file change longer than 4,000 characters and names every file after the diff is shortened', async () => {
    const rawDiff = makeMultiFileDiff(90_000)
    expect(rawDiff.length).toBeGreaterThan(4_000)
    expect(rawDiff.startsWith('diff --git ')).toBe(true)
    const quoted = quoteAxiDiff(rawDiff)
    expect(quoted.includes('\ndiff --git ')).toBe(false)
    expect(quoted).toContain('\\n')

    const fake = installFakeGithub({ rawDiff, axiDiff: quoted })
    restores.push(fake.restore)

    const readback = await defaultPullReader('demo/app', '42')
    expect(readback.diffText?.startsWith('diff --git ')).toBe(true)
    expect(readback.diffText).toContain('\ndiff --git a/docs/guide.md b/docs/guide.md')
    expect(readback.changedFiles).toEqual([...FILES])

    const opener = createReadOnlyEvidenceOpener({ pullReader: defaultPullReader })
    const opened = await opener({
      packet: makePacket(),
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: null,
      sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false },
      cardDescription: 'https://github.com/demo/app/pull/42',
    })
    const evidence = opened?.newEvidence.find(item => item.evidence_id === 'opened-pr-demo/app-42')
    expect(evidence?.changed_files).toEqual([...FILES])
    const captions = (evidence?.media ?? []).map(item => item.caption).join('\n')
    expect(captions).toContain('src/alpha.ts')
    expect(captions).toContain('src/beta.ts')
    expect(captions).toContain('docs/guide.md')
    expect(captions).not.toMatch(/no files changed/i)
    const omitted = [...(evidence?.cut_diff_files as string[] ?? []), ...(evidence?.omitted_diff_files as string[] ?? [])]
    expect(omitted.length).toBeGreaterThan(0)
  })

  it('says the change could not be read and never treats an empty file list as no files changed', async () => {
    const fake = installFakeGithub({
      diffFails: true,
      files: [],
      changedFiles: 0,
    })
    restores.push(fake.restore)

    const readback = await defaultPullReader('demo/app', '42')
    expect(readback.diffText).toBeNull()
    expect(readback.changedFiles).toEqual([])
    expect(readback.diffUnreadReason).toMatch(/could not be read/i)

    const opener = createReadOnlyEvidenceOpener({ pullReader: defaultPullReader })
    const opened = await opener({
      packet: makePacket(),
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: null,
      sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false },
      cardDescription: 'https://github.com/demo/app/pull/42',
    })
    const evidence = opened?.newEvidence.find(item => item.evidence_id === 'opened-pr-demo/app-42')
    const captions = (evidence?.media ?? []).map(item => item.caption).join('\n')
    expect(captions).toMatch(/could not be read/i)
    expect(captions).toMatch(/changed-file list is unavailable/i)
    expect(captions).not.toMatch(/no files changed/i)
  })

  it.each(['', '  \n '])('marks a blank change as unread and retains metadata (%j)', async rawDiff => {
    restores.push(installFakeGithub({ rawDiff }).restore)
    const readback = await defaultPullReader('demo/app', '42')
    expect(readback.diffText).toBeNull()
    expect(readback.changedFiles).toEqual(FILES)
    expect(readback.diffUnreadReason).toMatch(/could not be read/i)
  })

  it('splits Git-quoted filenames and reports metadata-only files as omitted', async () => {
    const rawDiff = makeFileDiff('a.ts', 10) + '\n' + String.raw`diff --git "a/docs/\303\251.txt" "b/docs/\303\251.txt"` + '\n+' + 'x'.repeat(90000)
    const paths = ['a.ts', 'docs/é.txt', 'missing.ts']
    restores.push(installFakeGithub({ rawDiff, files: paths.map(path => ({ path })) }).restore)
    const opened = await createReadOnlyEvidenceOpener({ pullReader: defaultPullReader })({
      packet: makePacket(), missingCriterionIds: ['AC-01'], openEvidenceRequest: null,
      sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false },
      cardDescription: 'https://github.com/demo/app/pull/42',
    })
    const evidence = opened?.newEvidence[0]
    expect(evidence?.changed_files).toEqual(paths)
    expect(evidence?.cut_diff_files).toEqual(['docs/é.txt'])
    expect(evidence?.omitted_diff_files).toEqual(['missing.ts'])
    expect(evidence?.opened_scope).toBe('pr_metadata_only')
  })

  it('uses rename and destination metadata when a path contains a header separator', async () => {
    const rawDiff = [
      'diff --git a/old b/name.ts b/new.ts', 'similarity index 100%', 'rename from old b/name.ts', 'rename to new.ts',
      'diff --git a/old b/name2.ts b/other.ts', '--- a/old b/name2.ts', '+++ b/other.ts', '@@ -1 +1 @@', '-a', '+b',
    ].join('\n')
    const paths = ['new.ts', 'other.ts']
    restores.push(installFakeGithub({ rawDiff, files: paths.map(path => ({ path })) }).restore)
    const opened = await createReadOnlyEvidenceOpener({ pullReader: defaultPullReader })({
      packet: makePacket(), missingCriterionIds: ['AC-01'], openEvidenceRequest: null,
      sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false },
      cardDescription: 'https://github.com/demo/app/pull/42',
    })
    const evidence = opened?.newEvidence[0]
    expect(evidence?.changed_files).toEqual(paths)
    expect(evidence?.opened_scope).toBe('pr_full_readback')
    expect(evidence?.omitted_diff_files).toEqual([])
  })

  it('retrieves all filename pages when the diff fails', async () => {
    const paths = Array.from({ length: 137 }, (_, i) => `src/file-${i}.ts`)
    restores.push(installFakeGithub({
      diffFails: true, files: paths.slice(0, 100).map(path => ({ path })),
      changedFiles: paths.length, paginatedPaths: paths,
    }).restore)
    const readback = await defaultPullReader('demo/app', '42')
    expect(readback.changedFiles).toEqual(paths)
    expect(readback.changedFilesPartial).toBe(false)
  })

  it('falls back to the metadata file list and says when that list is partial', async () => {
    const listed = Array.from({ length: 100 }, (_, index) => ({ path: `src/file-${index + 1}.ts` }))
    const fake = installFakeGithub({
      diffFails: true,
      files: listed,
      changedFiles: 137,
    })
    restores.push(fake.restore)

    const readback = await defaultPullReader('demo/app', '42')
    expect(readback.diffText).toBeNull()
    expect(readback.changedFiles).toHaveLength(100)
    expect(readback.changedFiles[0]).toBe('src/file-1.ts')
    expect(readback.changedFilesPartial).toBe(true)
    expect(readback.changedFileCount).toBe(137)

    const opener = createReadOnlyEvidenceOpener({ pullReader: defaultPullReader })
    const opened = await opener({
      packet: makePacket(),
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: null,
      sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false },
      cardDescription: 'https://github.com/demo/app/pull/42',
    })
    const evidence = opened?.newEvidence.find(item => item.evidence_id === 'opened-pr-demo/app-42')
    expect(evidence?.changed_files).toHaveLength(100)
    expect(evidence?.media.find(item => item.kind === 'pr_diff_unread')?.caption).not.toContain('src/file-')
    const captions = (evidence?.media ?? []).map(item => item.caption).join('\n')
    expect(captions).toMatch(/could not be read/i)
    expect(captions).toMatch(/partial/i)
    expect(captions).toContain('100 of 137')
    expect(captions).not.toMatch(/no files changed/i)
  })

  it('keeps the change and file list when the separate overview read fails', async () => {
    restores.push(installFakeGithub({ viewFails: true }).restore)
    const readback = await defaultPullReader('demo/app', '42')
    expect(readback.diffText?.startsWith('diff --git ')).toBe(true)
    expect(readback.changedFiles).toEqual([...FILES])
    expect(readback.viewText).toBe('')
    expect(readback.viewUnreadReason).toMatch(/overview read failed|Command failed|exit/i)

    const opener = createReadOnlyEvidenceOpener({ pullReader: defaultPullReader })
    const opened = await opener({
      packet: makePacket(),
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: null,
      sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false },
      cardDescription: 'https://github.com/demo/app/pull/42',
    })
    const evidence = opened?.newEvidence.find(item => item.evidence_id === 'opened-pr-demo/app-42')
    expect(evidence?.changed_files).toEqual([...FILES])
    const captions = (evidence?.media ?? []).map(item => item.caption).join('\n')
    expect(captions).toContain('src/alpha.ts')
    expect(captions).toMatch(/overview could not be read/i)
    expect((opened?.unavailableSources ?? []).some(item => item.source.endsWith(':overview'))).toBe(true)
  })
})
