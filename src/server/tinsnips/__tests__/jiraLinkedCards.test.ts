import { expect, it, vi } from 'vitest'
import { createReadOnlyEvidenceOpener } from '../../inspector/reviewer/opener'
import { JiraWriteError } from '../../reconciliation/jira'
import type { JiraWork } from '../../reconciliation/jiraWork'
import { JiraCardSource, packetFromCopy } from '../source'

it('opens finished cards outside the review list read-only and reports missing and refused reads separately', async () => {
  const at = '2026-01-01T00:00:00Z'
  const target = { id: '1', key: 'DEMO-1', title: 'Review' }
  const primary = { ...target, name: target.title, updated_at: at, status: 'Ready for Review',
    description: '## Acceptance criteria\n- AC-01: Verify DEMO-2, DEMO-3 and DEMO-4' }
  const done = { id: '2', key: 'DEMO-2', status: 'Done', description: 'Completed dependency' }
  const jira = {
    get: vi.fn(async (id: string, details: boolean) => {
      if (id === target.id) return { outcome: 'available', card: primary }
      if (id === done.id && details) return { outcome: 'available', card: done,
        comments: [{ id: '7', created_at: at, body: 'Verified result' }] }
      return { outcome: 'unavailable', message: 'Card read refused' }
    }),
    readCardByKey: vi.fn(async (key: string) => {
      if (key === 'DEMO-3') throw new JiraWriteError(404, 'GET')
      return key === done.key ? done : { id: '4', key }
    }),
    allNotes: async () => ({ comments: [], complete: true }),
    listAttachments: async () => [],
    transition: vi.fn(),
    link: vi.fn(),
  }
  const source = new JiraCardSource(jira as unknown as JiraWork, async () => ({
    targets: [target], expected: 1, complete: true, reason: null,
  }))
  const { record, deps } = await source.reviewerInput((await source.listReviewCards()).targets[0]!)
  const opened = await createReadOnlyEvidenceOpener({ ...deps, allowedProjects: new Set(['DEMO']) })({
    packet: packetFromCopy({ ...record, attachments: [], changelog: [] }),
    cardId: target.id, cardDescription: record?.card.description, recentComments: [],
    missingCriterionIds: ['AC-01'], openEvidenceRequest: null,
    sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false },
  })

  const evidence = opened?.newEvidence.find(item => item.evidence_id === 'opened-card-DEMO-2')
  expect(evidence?.media[0]?.caption).toContain('Completed dependency')
  expect(evidence?.media[1]?.caption).toContain('Verified result')
  expect(opened?.unavailableSources).not.toContainEqual(expect.objectContaining({ source: 'card:DEMO-2' }))
  expect(opened?.unavailableSources).toContainEqual(expect.objectContaining({
    source: 'card:DEMO-3', reason: 'Linked card unavailable via read-only get_work',
  }))
  expect(opened?.unavailableSources).toContainEqual(expect.objectContaining({
    source: 'card:DEMO-4', reason: 'Card read refused',
  }))
  expect(jira.transition).not.toHaveBeenCalled()
  expect(jira.link).not.toHaveBeenCalled()
})
