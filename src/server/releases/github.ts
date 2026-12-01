import { z } from 'zod'
import type { ReleaseObject, NativeReleaseEvidence, ReleaseContainment, ReleasePublicationRun } from '../../shared/releaseObjects'
import { activeReleaseLinks, type ReleasesRead } from '../../shared/releases'
import { githubJson } from '../pulls/github'
import { ReleaseMembershipReader } from './membership'

const repository = 'fortresspower/cmsandbox'
const catalogTtl = 120_000
const machineCatalogFreshness = 106_000
const actionsTtl = 60_000
const publicationWorkflow = '.github/workflows/release-production.yml'
const publicationWindowPreMs = 15_000
const publicationWindowPostMs = 15 * 60_000
const actionsInterval = (open: boolean | undefined) => open ? actionsTtl : catalogTtl
const sha = z.string().regex(/^[a-f0-9]{40,64}$/)
const tagSchema = z.object({ name: z.string(), commit: z.object({ sha }) })
const recordSchema = z.object({ tag_name: z.string(), html_url: z.string(), body: z.string().nullable(), published_at: z.string().nullable(), target_commitish: z.string().optional(), draft: z.boolean(), prerelease: z.boolean().default(false) })
const runSchema = z.object({ id: z.number(), name: z.string(), path: z.string(), html_url: z.string(), head_sha: sha, head_branch: z.string().nullable(), event: z.string(), status: z.string(), conclusion: z.string().nullable(), run_attempt: z.number(), created_at: z.string(), updated_at: z.string(), run_started_at: z.string().nullable().optional() })
const version = (name: string) => /^v\d+\.\d+\.\d+$/.test(name)
const compareTags = (a: { name: string }, b: { name: string }) => {
  const left = a.name.slice(1).split('.').map(Number), right = b.name.slice(1).split('.').map(Number)
  return right[0]! - left[0]! || right[1]! - left[1]! || right[2]! - left[2]!
}
type Tag = z.infer<typeof tagSchema>
function actionsTags(tags: Tag[], selectedTag?: string) {
  const recent = tags.slice(0, 5)
  const selected = tags.find(tag => tag.name === selectedTag)
  if (selected && !recent.includes(selected)) recent.push(selected)
  return recent
}

type Read = typeof githubJson
export interface GithubReleaseRead {
  releases: ReleaseObject[]
  status: 'fresh' | 'partial' | 'unknown'
  observedAt: string | null
  refreshing?: boolean
  warnings: string[]
}

/** Parse only the generated native-release block. Operator prose outside it is
 * retained as notes, never interpreted as deployment or acceptance evidence. */
export function nativeReleaseSummary(body: string): Pick<NativeReleaseEvidence, 'snapshotAt' | 'componentResults'> {
  const block = body.split('<!-- native-production-release:start -->')[1]?.split('<!-- native-production-release:end -->')[0] ?? ''
  return {
    snapshotAt: /^Snapshot: (\S+)/m.exec(block)?.[1] ?? null,
    componentResults: block.split('\n').flatMap(line => {
      const row = /^\| ([^|]+) \| ([^|]+) \| \[(?:run[^\]]*|workflow)\]\((https:\/\/github\.com\/[^)]+)\) \|$/.exec(line)
      return row ? [{ component: row[1]!.trim(), result: row[2]!.trim(), url: row[3]! }] : []
    }),
  }
}

/** Verify publish-time release commit from the GitHub Release metadata and
 * immutable tag-push workflow run rather than mutable release-body snapshots. */
function verifyReleasePublication({ kind, version, sourceSha, github, readable, publicationRuns }: {
  kind: ReleaseObject['kind']
  version: string
  sourceSha: string | null
  github: NativeReleaseEvidence
  readable: boolean
  publicationRuns: ReleasePublicationRun[]
}): Pick<NativeReleaseEvidence, 'publishedRevision' | 'publicationStatus' | 'publicationReason' | 'publicationRun'> {
  if (kind !== 'production') {
    return { publishedRevision: null, publicationStatus: 'unverified', publicationReason: 'Release is a draft or prerelease', publicationRun: null }
  }
  if (github.record !== 'available') {
    return { publishedRevision: null, publicationStatus: github.record === 'missing' ? 'unverified' : 'unknown',
      publicationReason: github.record === 'missing' ? 'GitHub Release record is missing' : 'GitHub Release record is unknown', publicationRun: null }
  }
  if (!sourceSha || !sha.safeParse(sourceSha).success) {
    return { publishedRevision: null, publicationStatus: 'unknown', publicationReason: 'Release source commit is unknown', publicationRun: null }
  }
  if (github.targetCommitish !== sourceSha) {
    return { publishedRevision: null, publicationStatus: 'unverified', publicationReason: 'Release target_commitish does not match the tag commit', publicationRun: null }
  }
  const publishedMs = github.publishedAt ? Date.parse(github.publishedAt) : NaN
  if (!Number.isFinite(publishedMs)) {
    return { publishedRevision: null, publicationStatus: 'unverified', publicationReason: 'Release published_at timestamp is unavailable', publicationRun: null }
  }
  if (/> Warning: Tag moved since this event/.test(github.body ?? '')) {
    return { publishedRevision: null, publicationStatus: 'unverified', publicationReason: 'Release record reports that the tag moved', publicationRun: null }
  }
  if (!readable) {
    return { publishedRevision: null, publicationStatus: 'unknown', publicationReason: 'Publish-time Actions workflow evidence is pending, stale or unreadable', publicationRun: null }
  }
  const matching = publicationRuns.filter(run => run.branch === version && run.sha === sourceSha && run.event === 'push')
  if (matching.length !== 1) {
    return { publishedRevision: null, publicationStatus: 'unverified',
      publicationReason: matching.length === 0 ? 'No publish-time tag-push workflow run proves this release' : 'Multiple publish-time tag-push workflow runs exist for this tag',
      publicationRun: null }
  }
  const run = matching[0]!
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    return { publishedRevision: null, publicationStatus: 'unverified', publicationReason: 'Publish-time tag-push workflow run has not succeeded', publicationRun: run }
  }
  const createdMs = Date.parse(run.createdAt), updatedMs = Date.parse(run.updatedAt)
  if (!Number.isFinite(createdMs) || !Number.isFinite(updatedMs) ||
      publishedMs < createdMs - publicationWindowPreMs || publishedMs > Math.min(updatedMs, createdMs + publicationWindowPostMs)) {
    return { publishedRevision: null, publicationStatus: 'unverified', publicationReason: 'Release publication time does not match the publish-time workflow run', publicationRun: run }
  }
  return { publishedRevision: sourceSha, publicationStatus: 'verified', publicationReason: null, publicationRun: run }
}

/** Catalog and observations use the PR screen's Reader transport. No coordinator
 * export, GitHub mutation, synthetic deployment receipt or local release ledger.
 * Work is incremental to keep this shared API budget and HTTP latency bounded. */
export class GithubReleaseReader {
  private cached: GithubReleaseRead | null = null
  private catalog: {
    until: number
    observedAt: string
    inputs: Awaited<ReturnType<GithubReleaseReader['readCatalog']>>
    ranges: Map<string, Awaited<ReturnType<ReleaseMembershipReader['get']>>>
  } | null = null
  private usableCatalog: GithubReleaseReader['catalog'] = null
  private catalogPending: Promise<NonNullable<GithubReleaseReader['catalog']>> | null = null
  private projectedCatalog: GithubReleaseReader['catalog'] = null
  private selectedTag: string | undefined
  private pending: Promise<void> | null = null
  private actionsPending: Promise<void> | null = null
  private details = new Map<string, { at: number; observedAt: string | null; runs: NativeReleaseEvidence['runs']; publicationRuns: ReleasePublicationRun[]; known: boolean; open: boolean }>()
  private containment = new Map<string, ReleaseContainment & { retryAt: number }>()
  private containmentPending: Promise<void> | null = null
  private memberships: ReleaseMembershipReader
  constructor(private read: Read = githubJson, private now = Date.now) { this.memberships = new ReleaseMembershipReader(read, now) }

  async get(data: ReleasesRead, tag?: string): Promise<GithubReleaseRead> {
    while (this.pending || !this.catalog || this.catalog.until <= this.now() || this.projectedCatalog !== this.catalog || tag !== this.selectedTag) {
      const refreshing = this.pending
      this.pending ??= this.refresh(tag).then(result => {
        this.cached = result
        this.selectedTag = tag
      }).finally(() => { this.pending = null })
      if (refreshing) await Promise.all([refreshing, this.refreshPublishedActions(tag)])
      else await this.pending
      if (tag === this.selectedTag) break
    }
    await this.refreshPublishedActions(tag)
    await this.refreshContainment(data)
    return this.project(data)
  }

  /** Display never waits for GitHub or PR history. Refresh publishes the tag
   * catalog first, then component runs and membership as each read completes. */
  display(data: ReleasesRead, tag?: string): GithubReleaseRead {
    void this.get(data, tag).catch(() => {})
    return this.project(data)
  }

  private containmentKey(merge: string, source: string) { return `${repository}:${merge}:${source}` }
  private async refreshContainment(data: ReleasesRead) {
    if (this.containmentPending) return this.containmentPending
    const release = this.project(data).releases.find(release => release.kind === 'production' && !release.provenance.historical &&
      release.github?.record === 'available' && !!release.github.publishedAt && !!release.sourceSha)
    if (!release?.sourceSha) return
    const source = release.sourceSha
    const candidates = data.pulls.filter(pull => pull.repository === repository && pull.state === 'merged' && pull.freshness === 'fresh' && sha.safeParse(pull.mergeSha).success)
      .map(pull => ({ pull, key: this.containmentKey(pull.mergeSha!, source) }))
      .filter(({ key }) => { const prior = this.containment.get(key); return !prior || prior.state === 'unknown' && prior.retryAt <= this.now() })
      // Unread pairs go first so an unavailable comparison cannot starve later PRs.
      .sort((a, b) => Number(this.containment.has(a.key)) - Number(this.containment.has(b.key))).slice(0, 4)
    this.containmentPending = Promise.all(candidates.map(async ({ pull, key }) => {
      let state: ReleaseContainment['state'] = 'unknown', reason: string | null = 'Production merge ancestry is unavailable'
      try {
        const result = await this.read(`/repos/${repository}/compare/${pull.mergeSha}...${source}`, '{status,merge_base_commit:{sha:.merge_base_commit.sha}}') as { status?: string; merge_base_commit?: { sha?: string } }
        if (['ahead', 'identical'].includes(result.status ?? '') && result.merge_base_commit?.sha === pull.mergeSha) { state = 'included'; reason = null }
        else if (['behind', 'diverged'].includes(result.status ?? '')) { state = 'absent'; reason = 'Effective merge is not an ancestor of the production release source' }
      } catch { /* Unknown comparisons retry; no CLI stderr or credentials escape. */ }
      this.containment.set(key, { pull: pull.url, mergeSha: pull.mergeSha, state, observedAt: new Date(this.now()).toISOString(), reason, retryAt: this.now() + 60_000 })
      if (this.containment.size > 512) this.containment.delete(this.containment.keys().next().value!)
    })).then(() => {}).finally(() => { this.containmentPending = null })
    return this.containmentPending
  }

  private project(data: ReleasesRead, catalog = this.cached): GithubReleaseRead {
    const value = catalog ?? { releases: [], status: 'unknown' as const, observedAt: null, warnings: ['Reading GitHub release sources.'] }
    const releases = value.releases.map(release => {
      const pulls = release.pulls.map(pull => ({ ...pull, links: data.pulls.find(existing => existing.id === pull.id)?.links ?? [] }))
      const ids = new Set(pulls.map(pull => pull.id)), cards = new Set(pulls.flatMap(pull => activeReleaseLinks(pull).map(link => link.cardId)))
      const detail = this.details.get(`${release.version}:${release.sourceSha}`)
      const readable = value.status !== 'unknown' && !!detail?.known && detail.at > this.now() - actionsInterval(detail.open)
      const runs = detail?.runs ?? []
      const latest = [...new Map([...runs].sort((a, b) => a.id - b.id).map(run => [run.workflow, run] as const)).values()]
      const actions = release.kind === 'production' && release.github ? {
        state: !readable ? 'Unknown' : !runs.length ? 'Deployment unknown' : latest.some(run => run.status === 'completed' && run.conclusion !== 'success') ? 'Failed/unfinished components' : latest.some(run => run.status !== 'completed') ? 'Running' : 'Awaiting PROD verification',
      } : {}
      const gaps = [...release.gaps]
      if (detail && !runs.length) gaps.push('No matching component tag runs observed; deployment remains unknown. Older Actions history may have expired.')
      if (release.kind === 'production' && !readable) gaps.push(detail ? 'Actions evidence is pending, stale or unreadable; retained runs are last known.' : 'Actions evidence pending; release activity is unknown until read.')
      const containedPulls = release.kind === 'production' ? data.pulls.filter(pull => pull.repository === repository).map((pull): ReleaseContainment => {
        const proof = pull.mergeSha && release.sourceSha && pull.state === 'merged' && pull.freshness === 'fresh'
          ? this.containment.get(this.containmentKey(pull.mergeSha, release.sourceSha)) : undefined
        return { pull: pull.url, mergeSha: pull.mergeSha, state: proof?.state ?? 'unknown', observedAt: proof?.observedAt ?? null,
          reason: proof?.reason ?? (proof?.state === 'included' ? null : 'Fresh effective merge and production ancestry comparison pending') }
      }) : undefined
      const publicationRuns = detail?.publicationRuns ?? []
      const publication = release.github
        ? verifyReleasePublication({
          kind: release.kind, version: release.version, sourceSha: release.sourceSha,
          github: release.github, readable: release.kind === 'production' && readable, publicationRuns,
        })
        : {}
      return { ...release, ...actions,
        observedAt: runs.map(run => run.updatedAt).sort().at(-1) ?? release.observedAt,
        provenance: { ...release.provenance, asOf: detail?.observedAt ?? release.provenance.asOf,
          historical: release.kind === 'production' ? !readable : release.provenance.historical },
        github: release.github ? { ...release.github, ...publication, runs, runsStatus: release.kind === 'production' && readable ? 'fresh' as const : 'unknown' as const } : undefined,
        gaps, pulls, containedPulls, supportingPulls: data.pulls.filter(pull => !ids.has(pull.id) && activeReleaseLinks(pull).some(link => cards.has(link.cardId))) }
    })
    const status = value.status === 'unknown' ? 'unknown' : value.warnings.length || releases.some(release => release.kind === 'production' && release.github?.runsStatus === 'unknown') ? 'partial' : 'fresh'
    return { ...value, status, refreshing: !!(this.pending || this.actionsPending), releases }
  }

  private async list(path: string) {
    const result: unknown[] = []
    // GitHub's page parameter is bounded by the broker. At the limit preserve
    // known rows and report partial coverage rather than certify completeness.
    for (let page = 1; page <= 10; page++) {
      const rows = await this.read(`${path}?per_page=100&page=${page}`)
      if (!Array.isArray(rows)) throw new Error('Incomplete GitHub catalog')
      result.push(...rows)
      if (rows.length < 100) return { rows: result, complete: true }
    }
    return { rows: result, complete: false }
  }

  private readCatalog() {
    return Promise.allSettled([this.list(`/repos/${repository}/tags`), this.list(`/repos/${repository}/releases`), this.read(`/repos/${repository}/branches/main`)])
  }

  private async currentCatalog(minFreshMs = 0, refresh = false) {
    if (!refresh && this.catalog && this.catalog.until > this.now() + minFreshMs) return this.catalog
    const observedAt = new Date(this.now()).toISOString()
    this.catalogPending ??= this.readCatalog().then(inputs => {
      const catalog = { inputs, observedAt, until: Date.parse(observedAt) + catalogTtl, ranges: new Map() }
      this.catalog = catalog
      if (this.usableTags(inputs[0])) this.usableCatalog = catalog
      return catalog
    }).finally(() => { this.catalogPending = null })
    return this.catalogPending
  }

  private usableTags(read: Awaited<ReturnType<GithubReleaseReader['readCatalog']>>[0]) {
    return read.status === 'fulfilled' && z.array(tagSchema).safeParse(read.value.rows).success
  }

  async getCatalog(data: ReleasesRead, refresh = false): Promise<GithubReleaseRead> {
    const catalog = await this.currentCatalog(machineCatalogFreshness, refresh)
    if (!this.usableTags(catalog.inputs[0]) && this.usableCatalog) {
      const retained = this.catalogProjection(this.usableCatalog).publish()
      return this.project(data, { ...retained, status: 'partial',
        warnings: [...retained.warnings, 'GitHub version tags unavailable; showing the last known tag catalog.'] })
    }
    const { publish } = this.catalogProjection(catalog)
    const projection = publish()
    const [tagRead] = catalog.inputs
    if (projection.status !== 'unknown' && tagRead.status === 'fulfilled' && tagRead.value.complete) {
      projection.releases = projection.releases.map(release =>
        version(release.version) ? { ...release, tagFreshness: 'fresh' as const } : release)
    }
    return this.project(data, projection)
  }

  private catalogProjection({ inputs: [tagRead, recordRead, mainRead], observedAt, ranges }: NonNullable<GithubReleaseReader['catalog']>) {
    const warnings: string[] = []
    if (tagRead.status === 'rejected') {
      return { tags: [], mainSha: null, publish: (): GithubReleaseRead => ({ status: 'unknown', observedAt: this.cached?.observedAt ?? null, warnings: ['GitHub version tags unavailable; release history is unknown.'], releases: (this.cached?.releases ?? []).map(release => ({ ...release, state: 'Unknown', provenance: { ...release.provenance, historical: true }, gaps: [...new Set([...release.gaps, 'GitHub version tags unavailable; this is a last-known observation.'])] })) }) }
    }
    let tags: z.infer<typeof tagSchema>[]
    try { tags = z.array(tagSchema).parse(tagRead.value.rows).filter(tag => version(tag.name)).sort(compareTags) }
    catch { return { tags: [], mainSha: null, publish: (): GithubReleaseRead => ({ status: 'unknown', observedAt: null, warnings: ['GitHub version tags unreadable; release history is unknown.'], releases: [] }) } }
    if (!tagRead.value.complete) warnings.push('GitHub tag history is partial; older releases may be missing.')
    let records: z.infer<typeof recordSchema>[] = [], recordsKnown = false
    if (recordRead.status === 'fulfilled') {
      try { records = z.array(recordSchema).parse(recordRead.value.rows); recordsKnown = recordRead.value.complete } catch { /* Unknown, not absent. */ }
    }
    if (!recordsKnown) warnings.push('GitHub Release records unavailable or incomplete; missing records are unknown.')
    const main = mainRead.status === 'fulfilled' ? z.object({ commit: z.object({ sha }) }).safeParse(mainRead.value) : null
    const mainSha = main?.success ? main.data.commit.sha : null
    if (!mainSha) warnings.push('Main HEAD is unavailable; untagged work is unknown.')
    // Publish identities before waiting for Actions, compare or per-commit PRs.
    const publish = () => {
      const releases = tags.map((tag): ReleaseObject => {
        const record = records.find(record => record.tag_name === tag.name)
        const previous = this.cached?.releases.find(release => release.version === tag.name && release.sourceSha === tag.commit.sha)
        const range = ranges.get(tag.name)
        const gaps = ['Native Actions results do not establish current deployed component identities or feature acceptance.']
        if ((range?.files ?? previous?.scope ?? []).length >= 300) gaps.push('GitHub compare file scope may be truncated at 300 files; PR membership is read from paginated commits independently.')
        const summary = nativeReleaseSummary(record?.body ?? '')
        if (summary.componentResults.some(row => /unknown|unavailable|missing|pending cutover/i.test(row.result))) gaps.push('The GitHub Release snapshot has missing component evidence; inspect its native links.')
        return {
          id: `${repository}:tag:${tag.name}`, repository, version: tag.name, sourceSha: tag.commit.sha,
          kind: record?.draft ? 'draft' : record?.prerelease ? 'candidate' : 'production', candidateId: null, planId: null, executionId: null,
          scope: range?.files ?? previous?.scope ?? [], targets: [],
          state: 'Unknown',
          observedAt: record?.published_at ?? null,
          provenance: { source: 'GitHub version tag, Release record and component Actions runs', asOf: observedAt, historical: true },
          evidenceUrl: record?.html_url ?? `https://github.com/${repository}/tree/${tag.name}`,
          membership: range?.membership ?? previous?.membership ?? { status: 'pending', baseline: null, baselineSha: null, observedAt: null, reason: 'Git release comparison pending; Changes are unknown.' },
          pulls: range ? [...range.pulls.values()] : previous?.pulls ?? [], gaps,
          github: { record: record ? 'available' : recordsKnown ? 'missing' : 'unknown', url: record?.html_url ?? null, body: record?.body ?? null, publishedAt: record?.published_at ?? null, targetCommitish: record?.target_commitish ?? null, ...summary, runs: [], runsStatus: 'unknown' },
        }
      })
      if (tags[0] && mainSha !== tags[0].commit.sha) {
        const previous = this.cached?.releases.find(release => release.id === `${repository}:draft:main` && release.sourceSha === mainSha && release.membership.baseline === tags[0]!.name && release.membership.baselineSha === tags[0]!.commit.sha)
        const range = ranges.get('main'), baseline = tags[0]
        releases.push({ id: `${repository}:draft:main`, repository, version: 'main', sourceSha: mainSha,
          kind: 'draft', candidateId: null, planId: null, executionId: null, targets: [], state: mainSha ? 'Untagged work' : 'Unknown',
          scope: range?.files ?? previous?.scope ?? [], observedAt, provenance: { source: `Untagged main since ${baseline.name}`, asOf: observedAt, historical: !mainSha },
          evidenceUrl: `https://github.com/${repository}/compare/${baseline.name}...main`,
          membership: range ? { ...range.membership } : previous?.membership ?? { status: mainSha ? 'pending' : 'unknown', baseline: baseline.name, baselineSha: baseline.commit.sha, observedAt: null, reason: mainSha ? 'Reading untagged main changes.' : 'Main HEAD unavailable; untagged changes are unknown.' },
          pulls: range ? [...range.pulls.values()] : previous?.pulls ?? [],
          gaps: [`Main work since ${baseline.name} has no version tag; it is not a released version.`],
          github: { record: 'missing', url: null, body: null, publishedAt: null, targetCommitish: null, snapshotAt: null, componentResults: [], runs: [], runsStatus: 'unknown' },
        })
      }
      return { releases, observedAt, status: warnings.length ? 'partial' as const : 'fresh' as const, warnings: [...warnings] }
    }
    return { tags, mainSha, publish }
  }

  private async refresh(selectedTag?: string): Promise<GithubReleaseRead> {
    const catalog = await this.currentCatalog()
    this.projectedCatalog = catalog
    const { ranges } = catalog
    const { tags, mainSha, publish } = this.catalogProjection(catalog)
    const requested = tags.find(tag => tag.name === selectedTag)
    this.cached = publish()
    if (this.cached.status === 'unknown') return this.cached
    await this.refreshPublishedActions(selectedTag)
    for (const tag of new Set([tags[0], requested])) {
      if (!tag || ranges.has(tag.name)) continue
      ranges.set(tag.name, await this.memberships.get(repository, tag.commit.sha, tag.name, tags, undefined, tag.commit.sha === mainSha, tag.commit.sha !== mainSha))
      this.cached = publish()
    }
    if (!ranges.has('main') && tags[0] && mainSha && mainSha !== tags[0].commit.sha) {
      ranges.set('main', await this.memberships.since(repository, mainSha, tags[0]))
      this.cached = publish()
    }
    return publish()
  }

  private async refreshPublishedActions(selectedTag?: string) {
    while (this.actionsPending) await this.actionsPending
    if (!this.cached || this.cached.status === 'unknown') return
    const tags = this.cached.releases.flatMap(release => version(release.version) && release.sourceSha
      ? [{ name: release.version, commit: { sha: release.sourceSha } }] : [])
    const due = actionsTags(tags, selectedTag)
      .filter(tag => {
        const detail = this.details.get(`${tag.name}:${tag.commit.sha}`)
        return (detail?.at ?? -Infinity) <= this.now() - actionsInterval(detail?.open)
      })
    if (!due.length) return
    this.actionsPending = this.refreshActions(due).finally(() => { this.actionsPending = null })
    await this.actionsPending
  }

  private async refreshActions(recent: Tag[]) {
    const observedAt = new Date(this.now()).toISOString()
    // Read the small recent window, never every historical tag. Each completed
    // run read is visible independently of slow PR membership enrichment.
    for (let offset = 0; offset < recent.length; offset += 3) {
      await Promise.all(recent.slice(offset, offset + 3).map(async tag => {
        const key = `${tag.name}:${tag.commit.sha}`
        const runs: z.infer<typeof runSchema>[] = []
        let complete = false
        let failed = false
        try {
          for (let page = 1; page <= 10; page++) {
            // Match exact tag/event locally. The existing Reader already supports
            // head_sha; an extra event query needlessly depends on broker rollout.
            const raw = z.object({ total_count: z.number(), workflow_runs: z.array(runSchema) }).parse(await this.read(`/repos/${repository}/actions/runs?head_sha=${tag.commit.sha}&per_page=100&page=${page}`))
            runs.push(...raw.workflow_runs)
            if (runs.length >= raw.total_count) { complete = true; break }
            if (!raw.workflow_runs.length) break
          }
        } catch {
          failed = true
        }
        const visibleRuns = runs.filter(run => ['push', 'workflow_run'].includes(run.event) && run.head_sha === tag.commit.sha && run.head_branch === tag.name && run.path.split('@')[0] !== publicationWorkflow).map(run => ({ id: run.id, name: run.name, workflow: run.path, url: run.html_url, sha: run.head_sha, status: run.status, conclusion: run.conclusion, attempt: run.run_attempt, createdAt: run.created_at, updatedAt: run.updated_at, startedAt: run.run_started_at ?? null }))
        const publicationRuns = runs
          .filter(run => run.event === 'push' && run.head_sha === tag.commit.sha && run.head_branch === tag.name && run.path.split('@')[0] === publicationWorkflow)
          .map(run => ({ id: run.id, url: run.html_url, sha: run.head_sha, branch: run.head_branch!, event: run.event, status: run.status, conclusion: run.conclusion, createdAt: run.created_at, updatedAt: run.updated_at }))
          .sort((a, b) => a.id - b.id)
        const open = visibleRuns.some(run => run.status !== 'completed')
        const previous = this.details.get(key)
        this.details.set(key, {
          at: this.now(),
          observedAt: failed ? previous?.observedAt ?? null : observedAt,
          known: complete,
          open,
          runs: failed ? previous?.runs ?? [] : visibleRuns,
          publicationRuns: failed ? previous?.publicationRuns ?? [] : publicationRuns,
        })
      }))
    }
  }
}
