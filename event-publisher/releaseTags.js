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
const catalogFreshnessMs = 120_000
const publicationWindowPostMs = 15 * 60_000
const publicationWorkflow = '.github/workflows/release-production.yml'
const releasesEndpoint = 'http://127.0.0.1:5281/api/releases'
const tagPattern = /^v\d+\.\d+\.\d+$/
export const compareReleaseVersions = (a, b) => a.localeCompare(b, 'en', { numeric: true })
const isSha = value => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value)
const isPullUrl = url => typeof url === 'string' && /^https:\/\/github\.com\/fortresspower\/cmsandbox\/pull\/[1-9]\d*$/.test(url)
const verifiedPull = pull => isPullUrl(pull.url) && isSha(pull.mergeSha) && pull.state === 'merged' && pull.freshness === 'fresh'
const publicationRunsPath = tag => `repos/${tagRepository}/actions/workflows/release-production.yml/runs?event=push&branch=${encodeURIComponent(tag)}&per_page=100`

function publishRunPage(body, tag) {
  if (!body || !Number.isInteger(body.total_count) || !Array.isArray(body.workflow_runs) ||
      body.total_count !== body.workflow_runs.length || body.workflow_runs.length > 100) {
    throw new GitHubReadError('publish-time workflow verification is unavailable')
  }
  return body.workflow_runs.map(run => {
    if (!Number.isSafeInteger(run?.id) || run.id < 1 || typeof run.path !== 'string' ||
        run.path.split('@')[0] !== publicationWorkflow || run.event !== 'push' ||
        run.head_branch !== tag || !isSha(run.head_sha) || typeof run.status !== 'string' ||
        !(run.conclusion === null || typeof run.conclusion === 'string') ||
        !Number.isFinite(Date.parse(run.created_at)) || !Number.isFinite(Date.parse(run.updated_at))) {
      throw new GitHubReadError('publish-time workflow run response is unreadable')
    }
    return {
      id: run.id,
      sha: run.head_sha,
      status: run.status,
      conclusion: run.conclusion,
      createdAt: run.created_at,
      updatedAt: run.updated_at,
    }
  })
}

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

function catalogRefs(data) {
  if (!['fresh', 'partial'].includes(data?.releaseSource?.status) || !Array.isArray(data.releases)) return []
  return data.releases.filter(record => record?.repository === tagRepository && typeof record.version === 'string' &&
    tagPattern.test(record.version) && isSha(record.sourceSha))
}

function conflictsWithInventory(data, latest) {
  return catalogRefs(data).some(record => compareReleaseVersions(record.version, latest.tag) > 0 ||
    record.version === latest.tag && record.sourceSha !== latest.sha)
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
const releaseTagConflictReason = 'release catalog conflicts with the latest tag inventory'

function catalogPublicationError(latest, data, observedAt, movedInJournal) {
  if (movedInJournal) return 'tag moved; exact release publication cannot be verified'
  if (!data || !['fresh', 'partial'].includes(data?.releaseSource?.status)) {
    return 'Tin Star Releases catalog is unavailable'
  }
  const catalogMs = Date.parse(data.releaseSource.observedAt)
  const observedMs = Date.parse(observedAt)
  if (!Number.isFinite(catalogMs) || catalogMs > observedMs || observedMs - catalogMs >= catalogFreshnessMs) {
    return 'release catalog observation is stale'
  }
  const release = exactRelease(data, latest)
  if (!release) return 'release record is missing or does not match the tag commit'
  if (release.kind !== 'production') return 'release is a draft or prerelease'
  if (release.github?.record !== 'available') return 'release record is unavailable'
  if (release.github?.targetCommitish !== latest.sha) return 'release target_commitish does not match the tag commit'
  if (!Number.isFinite(Date.parse(release.github?.publishedAt))) return 'release publication time is unavailable'
  return null
}

function verifyPublishedRevision(latest, data, observedAt, movedInJournal, publishRuns, publishRunError) {
  const catalogError = catalogPublicationError(latest, data, observedAt, movedInJournal)
  if (catalogError) return { publishedRevision: null, reason: catalogError, evidence: null }
  if (publishRunError) return { publishedRevision: null, reason: publishRunError, evidence: null }
  if (!Array.isArray(publishRuns)) return { publishedRevision: null, reason: 'publish-time workflow verification is unavailable', evidence: null }
  if (publishRuns.length !== 1) {
    return {
      publishedRevision: null,
      reason: publishRuns.length === 0 ? 'no publish-time workflow run proves this release' : 'multiple publish-time workflow runs exist for this tag',
      evidence: null,
    }
  }
  const run = publishRuns[0]
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    return { publishedRevision: null, reason: 'publish-time workflow run has not succeeded', evidence: null }
  }
  const release = exactRelease(data, latest, 'production')
  const publishedMs = Date.parse(release.github.publishedAt)
  const createdMs = Date.parse(run.createdAt), updatedMs = Date.parse(run.updatedAt)
  if (publishedMs < createdMs || publishedMs > Math.min(updatedMs, createdMs + publicationWindowPostMs)) {
    return { publishedRevision: null, reason: 'release publication time does not match the publish-time workflow run', evidence: null }
  }
  return {
    publishedRevision: run.sha,
    reason: null,
    evidence: {
      catalogAt: data.releaseSource.observedAt,
      publishedAt: release.github.publishedAt,
      releaseUrl: release.github.url ?? null,
      targetCommitish: release.github.targetCommitish,
      runId: run.id,
      runUrl: `https://github.com/${tagRepository}/actions/runs/${run.id}`,
      runCreatedAt: run.createdAt,
    },
  }
}

function recordReleaseState(journal, { startedAt, observedAt, latest, publication, reason }, options) {
  const published = latest && publication?.publishedRevision === latest.sha ? publication : null
  const state = latest && {
    tag: latest.tag, revision: latest.sha, status: published ? 'published' : 'tagged',
    ...(published ? { publishedRevision: published.publishedRevision } : {}),
  }
  return recordStatePoll(journal, releaseStateSource, { startedAt, observedAt,
    maxAgeMs: published ? catalogFreshnessMs : 3 * tagInterval * 1000,
    partial: latest !== null && !published,
    reason: reason ?? (latest && !published ? publication?.reason ?? 'exact release publication revision is unverified' : null),
    samples: [{ id: releaseId, topic: 'tinstar.state.release.cmsandbox.prod', state,
      ...(published ? { measuredAt: published.evidence.catalogAt } : {}),
      evidence: {
        source_reference: {
          repository: tagRepository, environment: 'prod', tag: latest?.tag, sha: latest?.sha,
          ...(published ? {
            target_commitish: published.evidence.targetCommitish,
            published_at: published.evidence.publishedAt,
            release_url: published.evidence.releaseUrl,
            workflow_run_id: published.evidence.runId,
            workflow_run_url: published.evidence.runUrl,
            workflow_run_created_at: published.evidence.runCreatedAt,
            catalog_observed_at: published.evidence.catalogAt,
          } : {}),
        },
        confidence_basis: published
          ? 'immutable publish-time GitHub Actions tag-push workflow run matching published GitHub Release and unmoved version tag'
          : latest ? 'GitHub version tag inventory' : 'unknown',
      } }],
  }, options)
}

export function releaseTagObserver({ reader = githubReader(), fetchEndpoint = fetch, now = () => new Date(), publishState = false } = {}) {
  let pages = []
  let publishRunTag = null
  let publishRunCache = null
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
    let latest = null, candidateKey, disputed
    let stateStartedAt = inventoryAt
    let invalidated = false
    const stateObservedAt = () =>
      new Date(Math.max(now().getTime(), Date.parse(stateStartedAt) + Number(invalidated))).toISOString()
    function recordConflict(conflictingSha, workflowRunId) {
      const observedAt = stateObservedAt()
      journal.recordReleaseTagConflict({ tag: latest.tag, sha: latest.sha, conflictingSha, workflowRunId, observedAt }, () => {
        const prior = journal.providerFields(releaseStateSource.source_id, releaseId)?.state
        if (prior?.tag !== latest.tag || prior.status !== 'published') return
        recordReleaseState(journal, { startedAt: observedAt, observedAt, latest: null,
          reason: 'tag moved; exact release publication cannot be verified' }, { inTransaction: true })
        stateStartedAt = observedAt
        invalidated = true
      })
    }
    function recordCatalogConflict(data) {
      const conflicting = catalogRefs(data).find(record => record.version === latest.tag && record.sourceSha !== latest.sha)
      if (conflicting) recordConflict(conflicting.sourceSha)
      return !!conflicting
    }
    const accepted = journal.recordReleaseTags({ startedAt, observedAt: inventoryAt, tags, reason },
      publishState ? candidate => {
        latest = candidate?.missing === 0 ? candidate : null
        candidateKey = latest && `${latest.tag}/${latest.sha}`
        disputed = candidateKey && journal.hasReleaseTagConflict(candidateKey)
        const prior = journal.providerFields(releaseStateSource.source_id, releaseId)?.state
        const sameTag = latest && prior?.tag === latest.tag && prior.revision === latest.sha
        if (!disputed && latest && (!prior || sameTag)) return
        const why = disputed ? releaseTagConflictReason : reason ?? (!latest ? candidate ? 'highest version tag is unconfirmed missing' :
          'no current release version could be verified' : 'latest version tag changed')
        recordReleaseState(journal, { startedAt: inventoryAt, observedAt: inventoryAt, latest: null, reason: why }, { inTransaction: true })
        invalidated = true
      } : undefined)
    const target = journal.nextReleaseTagEvidence(now().toISOString())
    let healthy = accepted && !publishState
    if (latest) {
      let data = await readRelease(latest.tag, signal, true)
      recordCatalogConflict(data)
      if (signal?.aborted) return
      if (conflictsWithInventory(data, latest)) {
        if (!disputed) {
          const observedAt = stateObservedAt()
          journal.markReleaseTagConflict(candidateKey, () => recordReleaseState(journal, {
            startedAt: stateStartedAt, observedAt, latest: null, reason: releaseTagConflictReason,
          }, { inTransaction: true }))
          stateStartedAt = observedAt
          invalidated = true
          disputed = true
        }
        if (Date.parse(data.releaseSource.observedAt) < Date.parse(inventoryAt)) {
          data = await readRelease(latest.tag, signal, true, true)
          recordCatalogConflict(data)
        }
      }
      if (signal?.aborted) return
      if (disputed && exactRelease(data, latest)?.tagFreshness === 'fresh' &&
          !conflictsWithInventory(data, latest)) {
        journal.clearReleaseTagConflict(candidateKey)
        disputed = false
      }
      if (!disputed) {
        const movedInJournal = journal.hasReleaseTagMoved(latest.tag)
        const precheckAt = stateObservedAt()
        let publishRuns = null, publishRunError = null
        if (!catalogPublicationError(latest, data, precheckAt, movedInJournal)) {
          if (publishRunTag !== latest.tag) {
            publishRunTag = latest.tag
            publishRunCache = null
          }
          try {
            const sampledRuns = await reader.sample(publicationRunsPath(latest.tag), publishRunCache,
              body => publishRunPage(body, latest.tag), signal)
            publishRunCache = sampledRuns
            publishRuns = sampledRuns.value
          } catch (error) {
            publishRunError = error instanceof GitHubReadError ? error.message : 'publish-time workflow verification is unavailable'
          }
          const conflictingRun = publishRuns?.find(run => run.sha !== latest.sha)
          if (conflictingRun) recordConflict(conflictingRun.sha, conflictingRun.id)
          if (signal?.aborted) return
        }
        const observedAt = stateObservedAt()
        const publication = verifyPublishedRevision(latest, data, observedAt, journal.hasReleaseTagMoved(latest.tag), publishRuns, publishRunError)
        healthy = recordReleaseState(journal, { startedAt: stateStartedAt, observedAt, latest, publication })
        stateStartedAt = observedAt
        invalidated = true
      }
    }
    if (!target) return healthy
    const data = await readRelease(target.tag, signal)
    if (latest && recordCatalogConflict(data)) healthy = false
    return finishEvidence(target, data, signal, journal, healthy)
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
