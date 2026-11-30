import { GitHubReadError, githubReader } from './github.js'
import { recordStatePoll } from './state.js'

export const tagRepository = 'fortresspower/cmsandbox'
export const tagInterval = 90
export const releaseStateInterval = 75
export const tagSource = {
  source_id: 'github:cmsandbox-tags', provider: 'github', type: 'tag', mode: 'live', home_path: null,
  coverage: 'cmsandbox version tags and exact-SHA Releases evidence',
  command: 'GitHub REST conditional GET /tags',
}
export const releaseStateSource = { ...tagSource, source_id: 'github:cmsandbox-release-state', type: 'release',
  coverage: 'current version tag and exact GitHub Release publication', command: 'GitHub tags and Tin Star Releases API' }
export const pendingTagEvidence = {
  pulls: { coverage: 'pending', items: [] },
  cards: { coverage: 'pending', items: [] },
  runs: { coverage: 'pending', items: [] },
}

const releaseReadTimeoutMs = 8000
const machineCatalogTimeoutMs = 30_000
const releasesEndpoint = 'http://127.0.0.1:5281/api/releases'
const tagPattern = /^v\d+\.\d+\.\d+$/
export const compareReleaseVersions = (a, b) => a.localeCompare(b, 'en', { numeric: true })
const isSha = value => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value)
const isPullUrl = url => typeof url === 'string' && /^https:\/\/github\.com\/fortresspower\/cmsandbox\/pull\/[1-9]\d*$/.test(url)
const verifiedPull = pull => isPullUrl(pull.url) && isSha(pull.mergeSha) && pull.state === 'merged' && pull.freshness === 'fresh'

function tagPage(rows) {
  if (!Array.isArray(rows) || rows.length > 100 || rows.some(row => typeof row?.name !== 'string' || !isSha(row.commit?.sha))) {
    throw new GitHubReadError('unreadable GitHub tag page')
  }
  return rows.map(row => [row.name, row.commit.sha])
}

function cardLink(id) {
  if (typeof id !== 'string') return null
  if (/^[a-f0-9]{32}$/.test(id)) return `https://www.notion.so/${id}`
  const jira = /^jira:(fortresspower-jira\.atlassian\.net):[1-9]\d*:([1-9]\d*)$/.exec(id)
  return jira && `https://${jira[1]}/secure/IssueNavigator.jspa?jql=${encodeURIComponent(`id = ${jira[2]}`)}`
}

function exactRelease(data, { tag, sha }) {
  if (!data?.releaseSource || data.releaseSource.status === 'unknown' || !Array.isArray(data.releases)) return null
  return data.releases.find(record =>
    record.repository === tagRepository && record.version === tag && record.sourceSha === sha && record.kind === 'production')
}

function conflictsWithInventory(data, latest) {
  return ['fresh', 'partial'].includes(data?.releaseSource?.status) && Array.isArray(data.releases) &&
    data.releases.some(record => record?.repository === tagRepository && typeof record.version === 'string' &&
      tagPattern.test(record.version) && isSha(record.sourceSha) &&
      (compareReleaseVersions(record.version, latest.tag) > 0 ||
        record.version === latest.tag && record.sourceSha !== latest.sha))
}

const publicationMaxAgeMs = 120_000

function publishedRevision(release, { tag, sha }, catalogAt, observedAt) {
  if (release?.github?.record !== 'available' || typeof release.github.body !== 'string') return null
  const publishedAt = Date.parse(release.github.publishedAt)
  const age = Date.parse(observedAt) - Date.parse(catalogAt)
  if (!(age >= 0 && age < publicationMaxAgeMs && publishedAt <= Date.parse(catalogAt))) return null
  const blocks = [...release.github.body.matchAll(/<!-- native-production-release:start -->([\s\S]*?)<!-- native-production-release:end -->/g)]
  if (blocks.length !== 1) return null
  const lines = blocks[0][1].split(/\r?\n/)
  const selections = lines.filter(line => line.startsWith('Tag ['))
  const snapshots = lines.filter(line => line.startsWith('Snapshot: '))
  const snapshotAt = Date.parse(snapshots[0]?.split(' ')[1])
  const selected = `Tag [${tag}](https://github.com/${tagRepository}/tree/${tag}) · selected commit [${sha}](https://github.com/${tagRepository}/commit/${sha})`
  return selections.length === 1 && selections[0] === selected && snapshots.length === 1 && snapshotAt <= publishedAt ? sha : null
}

function releaseEvidence(data, target) {
  const release = exactRelease(data, target)
  if (!release) return null
  const { sha } = target

  const range = release.membership?.status ?? 'unknown'
  const rangePulls = release.pulls ?? []
  const verified = new Map(rangePulls.filter(verifiedPull).map(pull => [pull.url, { pull, basis: 'range' }]))
  const associations = new Map((data.pulls ?? []).map(pull => [pull.url, pull]))
  const links = new Map([...associations].map(([url, pull]) => [url, (pull.links ?? []).flatMap(link => {
    const cardUrl = link.active && !pull.exceptions?.includes(`Linked card unavailable: ${link.cardId}`) && cardLink(link.cardId)
    return cardUrl ? [{ pull: url, card_id: link.cardId, url: cardUrl }] : []
  })]))
  const ancestry = new Map((release.containedPulls ?? []).map(row => [row.pull, row]))
  let ancestryPending = false
  for (const [url, pull] of associations) {
    if (verified.has(url) || !isPullUrl(url) || !links.get(url).length) continue
    if (pull.freshness === 'fresh' && (pull.state === 'open' || pull.state === 'closed')) continue
    const proof = ancestry.get(url)
    if (!verifiedPull(pull) || !proof || proof.mergeSha !== pull.mergeSha || proof.state === 'unknown') {
      ancestryPending = true
    } else if (proof.state === 'included') {
      verified.set(url, { pull, basis: 'ancestry' })
    }
  }
  const pulls = [...verified.values()].sort((a, b) => a.pull.url.localeCompare(b.pull.url))
  const coverage = range === 'complete' && (!data.associationsComplete || ancestryPending ||
    rangePulls.some(pull => !verifiedPull(pull))) ? 'partial' : range
  const cards = data.associationsComplete ? pulls.flatMap(({ pull }) => links.get(pull.url) ?? [])
    .sort((a, b) => a.pull.localeCompare(b.pull) || a.card_id.localeCompare(b.card_id)) : []
  const freshRuns = release.github?.runsStatus === 'fresh'
  const runs = (release.github?.runs ?? [])
    .filter(run => run.sha === sha && Number.isSafeInteger(run.id) && run.id > 0 &&
      run.url === `https://github.com/${tagRepository}/actions/runs/${run.id}` &&
      typeof run.workflow === 'string')
    .map(run => ({ id: run.id, url: run.url, workflow: run.workflow, status: run.status, conclusion: run.conclusion, attempt: run.attempt,
      freshness: freshRuns ? 'fresh' : 'last_known' }))
    .sort((a, b) => a.id - b.id)

  return {
    pulls: { coverage, items: pulls.map(({ pull, basis }) => ({ url: pull.url, merge_sha: pull.mergeSha, basis })) },
    cards: { coverage: data.associationsComplete ? coverage : 'unknown', items: cards,
      availableLinks: data.associationsComplete ? links : undefined },
    runs: { coverage: freshRuns ? 'complete' : 'unknown', items: runs },
  }
}

const releaseId = `release:${tagRepository}:prod`

function recordReleaseState(journal, { startedAt, observedAt, latest, data, reason }, options) {
  const release = latest ? exactRelease(data, latest) : null
  const catalogAt = data?.releaseSource?.observedAt
  const published = latest && publishedRevision(release, latest, catalogAt, observedAt)
  const state = latest && { tag: latest.tag, revision: latest.sha, status: published ? 'published' : 'tagged',
    ...(published ? { publishedRevision: published } : {}) }
  return recordStatePoll(journal, releaseStateSource, { startedAt, observedAt,
    maxAgeMs: published ? publicationMaxAgeMs : 3 * tagInterval * 1000,
    partial: latest !== null && !published,
    reason: reason ?? (latest && !published ? 'exact release publication revision is unverified' : null),
    samples: [{ id: releaseId, topic: 'tinstar.state.release.cmsandbox.prod', state,
      measuredAt: published ? catalogAt : undefined,
      evidence: { source_reference: { repository: tagRepository, environment: 'prod', tag: latest?.tag, sha: latest?.sha,
        ...(published ? { catalog_observed_at: catalogAt, published_at: release.github.publishedAt, release_url: release.github.url } : {}) },
        confidence_basis: published ? 'native GitHub Release publication and exact version tag' : latest ? 'GitHub version tag inventory' : 'unknown' } }],
  }, options)
}

export function releaseTagObserver({ reader = githubReader(), fetchEndpoint = fetch, now = () => new Date(), publishState = false } = {}) {
  let pages = []
  async function readRelease(tag, signal, awaitCatalog = false, refreshCatalog = false) {
    try {
      const url = new URL(releasesEndpoint)
      url.searchParams.set('tag', tag)
      if (awaitCatalog) url.searchParams.set('awaitCatalog', '1')
      if (refreshCatalog) url.searchParams.set('refreshCatalog', '1')
      const timeout = AbortSignal.timeout(awaitCatalog ? machineCatalogTimeoutMs : releaseReadTimeoutMs)
      const response = await fetchEndpoint(url, {
        redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      if (!response.ok) { await response.body?.cancel(); return null }
      const body = await response.json()
      return body?.ok === true ? body.data : null
    } catch { return null }
  }
  return async (journal, signal) => {
    const startedAt = now().toISOString()
    let tags, reason = null
    try {
      const sampled = []
      const catalog = new Map()
      for (let page = 1; ; page++) {
        const result = await reader.sample(`repos/${tagRepository}/tags?per_page=100&page=${page}`, pages[page - 1], tagPage, signal)
        sampled.push(result)
        for (const [name, sha] of result.value) {
          // Page boundaries can shift when refs change during enumeration.
          if (catalog.has(name)) throw new GitHubReadError('GitHub tag pages overlapped; will retry the inventory')
          catalog.set(name, sha)
        }
        if (result.value.length < 100) break
      }
      pages = sampled
      tags = new Map([...catalog].filter(([name]) => tagPattern.test(name)))
    } catch (error) {
      reason = error instanceof GitHubReadError ? error.message : 'GitHub tag inventory could not be read'
    }
    if (signal?.aborted) return
    const inventoryAt = now().toISOString()
    let latest = null, invalidated = false
    const accepted = journal.recordReleaseTags({ startedAt, observedAt: inventoryAt, tags, reason },
      publishState ? candidate => {
        latest = candidate?.missing === 0 ? candidate : null
        const prior = journal.providerFields(releaseStateSource.source_id, releaseId)?.state
        if (latest && (!prior || prior.tag === latest.tag && prior.revision === latest.sha)) return
        const why = reason ?? (!latest ? candidate ? 'highest version tag is unconfirmed missing' :
          'no current release version could be verified' : 'latest version tag changed')
        recordReleaseState(journal, { startedAt: inventoryAt, observedAt: inventoryAt, latest: null, reason: why }, { inTransaction: true })
        invalidated = true
      } : undefined)
    const target = journal.nextReleaseTagEvidence(now().toISOString())
    let healthy = accepted && !publishState
    if (latest) {
      let data = await readRelease(latest.tag, signal, true)
      let catalogConflict = conflictsWithInventory(data, latest)
      if (catalogConflict && Date.parse(data.releaseSource.observedAt) < Date.parse(inventoryAt)) {
        const refreshed = await readRelease(latest.tag, signal, true, true)
        // Until the refreshed catalog confirms the restored tag, retain the
        // unresolved conflict rather than accepting an unavailable response.
        if (exactRelease(refreshed, latest)) {
          data = refreshed
          catalogConflict = conflictsWithInventory(data, latest)
        }
      }
      if (signal?.aborted) return
      const observedAt = new Date(Math.max(now().getTime(), Date.parse(inventoryAt) + Number(invalidated))).toISOString()
      healthy = recordReleaseState(journal, { startedAt: inventoryAt, observedAt, latest: catalogConflict ? null : latest, data,
        reason: catalogConflict ? 'release catalog conflicts with the latest tag inventory' : null })
    }
    if (!target) return healthy
    return finishEvidence(target, await readRelease(target.tag, signal), signal, journal, healthy)
  }

  function finishEvidence(target, data, signal, journal, healthy) {
    if (signal?.aborted) return
    const detail = releaseEvidence(data, target)
    const complete = detail && Object.values(detail).every(group => group.coverage === 'complete') &&
      detail.runs.items.length > 0 && detail.runs.items.every(run => run.status === 'completed')
    const observedAt = now()
    journal.recordReleaseTagEvidence(target, detail, observedAt.toISOString(),
      new Date(observedAt.getTime() + (complete ? 3600 : tagInterval) * 1000).toISOString())
    return healthy
  }
}
