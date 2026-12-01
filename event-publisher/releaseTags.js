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

function exactRelease(data, { tag, sha }, kind) {
  if (!data?.releaseSource || data.releaseSource.status === 'unknown' || !Array.isArray(data.releases)) return null
  return data.releases.find(record =>
    record?.repository === tagRepository && record.version === tag && record.sourceSha === sha &&
    (kind === undefined || record.kind === kind))
}

function conflictsWithInventory(data, latest) {
  return ['fresh', 'partial'].includes(data?.releaseSource?.status) && Array.isArray(data.releases) &&
    data.releases.some(record => record?.repository === tagRepository && typeof record.version === 'string' &&
      tagPattern.test(record.version) && isSha(record.sourceSha) &&
      (compareReleaseVersions(record.version, latest.tag) > 0 ||
        record.version === latest.tag && record.sourceSha !== latest.sha))
}

function releaseEvidence(data, target) {
  const release = exactRelease(data, target, 'production')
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
export const releaseTagConflictReason = 'release catalog conflicts with the latest tag inventory'

function recordReleaseState(journal, { startedAt, observedAt, latest, reason }, options) {
  const state = latest && { tag: latest.tag, revision: latest.sha, status: 'tagged' }
  return recordStatePoll(journal, releaseStateSource, { startedAt, observedAt,
    maxAgeMs: 3 * tagInterval * 1000,
    partial: latest !== null,
    reason: reason ?? (latest ? 'exact release publication revision is unverified' : null),
    samples: [{ id: releaseId, topic: 'tinstar.state.release.cmsandbox.prod', state,
      evidence: { source_reference: { repository: tagRepository, environment: 'prod', tag: latest?.tag, sha: latest?.sha },
        confidence_basis: latest ? 'GitHub version tag inventory' : 'unknown' } }],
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
    let latest = null, candidateKey, disputed, stateAt
    const accepted = journal.recordReleaseTags({ startedAt, observedAt: inventoryAt, tags, reason },
      publishState ? candidate => {
        latest = candidate?.missing === 0 ? candidate : null
        candidateKey = latest && `${latest.tag}/${latest.sha}`
        disputed = candidateKey && journal.hasReleaseTagConflict(candidateKey)
        const prior = journal.providerFields(releaseStateSource.source_id, releaseId)?.state
        const sameTag = latest && prior?.tag === latest.tag && prior.revision === latest.sha
        if (!disputed && latest && (!prior || sameTag && prior.status === 'tagged')) return
        const why = disputed ? releaseTagConflictReason : reason ?? (!latest ? candidate ? 'highest version tag is unconfirmed missing' :
          'no current release version could be verified' : sameTag ?
          'exact release publication revision is unverified' : 'latest version tag changed')
        recordReleaseState(journal, { startedAt: inventoryAt, observedAt: inventoryAt, latest: null, reason: why }, { inTransaction: true })
        stateAt = inventoryAt
      } : undefined)
    const target = journal.nextReleaseTagEvidence(now().toISOString())
    let healthy = accepted && !publishState
    if (latest) {
      const nextStateAt = () => new Date(Math.max(now().getTime(),
        stateAt ? Date.parse(stateAt) + 1 : Date.parse(inventoryAt))).toISOString()
      let data = await readRelease(latest.tag, signal, true)
      if (signal?.aborted) return
      if (conflictsWithInventory(data, latest)) {
        if (!disputed) {
          const observedAt = nextStateAt()
          journal.markReleaseTagConflict(candidateKey, () => recordReleaseState(journal, {
            startedAt: stateAt ?? inventoryAt, observedAt, latest: null, reason: releaseTagConflictReason,
          }, { inTransaction: true }))
          stateAt = observedAt
          disputed = true
        }
        if (Date.parse(data.releaseSource.observedAt) < Date.parse(inventoryAt)) {
          data = await readRelease(latest.tag, signal, true, true)
        }
      }
      if (signal?.aborted) return
      if (disputed && data?.releaseSource?.status === 'fresh' &&
          exactRelease(data, latest) && !conflictsWithInventory(data, latest)) {
        journal.clearReleaseTagConflict(candidateKey)
        disputed = false
      }
      if (!disputed) {
        healthy = recordReleaseState(journal, { startedAt: stateAt ?? inventoryAt, observedAt: nextStateAt(), latest })
      }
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
