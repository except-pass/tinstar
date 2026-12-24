import { join } from 'node:path'
import type { ReviewPacket } from '../../shared/reviewPacket'
import { JiraWork } from '../reconciliation/jiraWork'
import { jiraTransitions } from '../reconciliation/jiraWorkRules'
import type { InspectorCardTarget } from '../inspector/reader'
import { MemoryCardSource } from './source'
import type { TinsnipsStore } from './store'
import type { TopicEntry } from './topics'

const site = 'demo.atlassian.net'
const projectId = '10001'
const idFor = (key: string) => key.split('-').at(-1)!
const targetId = (key: string) => `jira:${site}:${projectId}:${idFor(key)}`
const moves = (['Accept Final', 'Accept Review', 'Reject Review'] as const).flatMap((name, index) =>
  jiraTransitions[name][1].map((to, offset) => ({ name, to: { name: to }, id: String(index * 10 + offset + 1) })))

// Every Jira request terminates here. There is no network fallback or live credential.
export class IsolatedSource extends MemoryCardSource {
  afterSelection?: (keys: string[]) => void
  sampleTopics?: Record<string, TopicEntry>

  override async readFacts(target: InspectorCardTarget) {
    return { area: 'Sample storefront', card_url: '/tinsnips.html?scope=isolated#' + target.key,
      parent: { key: 'DEMO-100', label: 'Review the checkout journey', url: '/tinsnips.html?scope=isolated' } }
  }

  override async listMedia(target: InspectorCardTarget, packet: ReviewPacket) {
    return (await super.listMedia(target, packet)).filter(item => this.mediaBytes[target.key + ':' + item.media_id])
      .map(item => ({ ...item, media_url: item.media_url + '?scope=isolated', duration_s: item.mime_type === 'video/mp4' ? 24 : null }))
  }

  readonly jiraTarget: JiraWork
  readonly failures = new Set<string>()
  readonly loseReadback = new Set<string>()
  readonly writes: string[] = []
  private readonly notes = new Map<string, unknown[]>()

  constructor(root: string, private readonly store: TinsnipsStore, packets: ReviewPacket[],
    bytes: Record<string, Buffer> = {}, types: Record<string, string> = {}) {
    super('isolated', packets, 'Isolated review record', {}, bytes, types)
    store.db.exec('CREATE TABLE IF NOT EXISTS demo_status (card_key TEXT PRIMARY KEY, status TEXT NOT NULL)')
    this.jiraTarget = new JiraWork({
      mode: 'work', url: 'https://' + site, projectId, token: 'unused', cloudId: 'demo',
      issueTypes: { Task: '10100', Epic: '10101' }, blocksLinkTypeId: '10000',
      fields: { owner: 'owner', decisions: 'decisions', blockerType: 'blockerType', blockerTarget: 'blockerTarget', blockerCondition: 'blockerCondition' },
    }, join(root, 'tinsnips', 'isolated'), this.respond.bind(this))
  }

  status(key: string) {
    return this.store.db.prepare('SELECT status FROM demo_status WHERE card_key=?').get(key)?.status ?? 'Ready for Review'
  }

  override async listReviewCards() {
    const list = await super.listReviewCards()
    const targets = list.targets.filter(row => this.status(row.key) === 'Ready for Review')
      .map(row => ({ ...row, id: targetId(row.key) }))
    return { ...list, targets, expected: targets.length }
  }

  override async resolveCard(key: string) {
    const row = await super.resolveCard(key)
    return row && this.status(key) === 'Ready for Review' ? { ...row, id: targetId(key) } : null
  }

  private async respond(raw: string, init?: RequestInit): Promise<Response> {
    const path = new URL(raw).pathname.split('/rest/api/3/')[1]!
    const now = new Date().toISOString()
    const author = { accountId: 'demo-service' }
    if (path === 'myself') return Response.json(author)
    if (path === 'serverInfo') return Response.json({ serverTime: now })
    const [, id, action, commentId] = path.split('/')
    const key = 'DEMO-' + id
    const row = await super.resolveCard(key)
    if (!row || !path.startsWith('issue/')) return Response.json({}, { status: 404 })
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (action === 'transitions') {
      if (init?.method !== 'POST') return Response.json({ transitions: moves })
      const move = moves.find(option => option.id === body.transition.id)
      if (!move || this.failures.has(key)) return Response.json({}, { status: 400 })
      this.store.db.prepare('INSERT OR REPLACE INTO demo_status VALUES (?, ?)').run(key, move.to.name)
      this.writes.push(key)
      return new Response(null, { status: 204 })
    }
    if (action === 'comment') {
      const comments = this.notes.get(key) ?? []
      if (init?.method === 'POST') {
        const note = { id: String(comments.length + 1), body: body.body, created: now, updated: now, author }
        this.notes.set(key, [...comments, note])
        return Response.json(note)
      }
      return Response.json(commentId ? comments[Number(commentId) - 1] : { startAt: 0, total: comments.length, comments })
    }
    if (this.status(key) !== 'Ready for Review' && this.loseReadback.delete(key)) throw new Error('Simulated lost readback')
    return Response.json({ id, key, properties: {}, fields: {
      project: { id: projectId }, issuetype: { id: '10100' }, summary: row.title, status: { name: this.status(key) },
      description: row.title, issuelinks: [], attachment: [], assignee: null, updated: now, duedate: null,
      owner: { value: 'Demo' }, decisions: null, blockerType: null, blockerTarget: null, blockerCondition: null,
    } })
  }
}
