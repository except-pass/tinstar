import { createHash } from 'node:crypto'
import { GitHubReadError, githubReader } from './github.js'
import { retryJournalBusy } from './journal.js'
import { recordStatePoll } from './state.js'

export const tagRepository = 'fortresspower/cmsandbox'
export const tagInterval = 90
export const releaseStateInterval = 75
export const releaseDeploymentMaxAgeMs = 7 * 24 * 3600_000
export const releaseDeployedEventType = 'cmsandbox.release.deployed'
export function releaseDeployedEventId(repo, tag) {
  return 'event:release-deployed-' + createHash('sha256').update(JSON.stringify([repo, tag])).digest('hex')
}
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
const releaseDeployWorkflows = [
  { name: 'Release applications', path: '.github/workflows/release-applications.yml' },
  { name: 'Release RA applications', path: '.github/workflows/release-ra-applications.yml' },
  { name: 'Release RA then Manager', path: '.github/workflows/release-ra-manager.yml' },
]
const releaseRecordWorkflow = {
  name: 'Release production',
  path: publicationWorkflow,
}
const releaseProductionMaxPages = 5
const releasesEndpoint = 'http://127.0.0.1:5281/api/releases'
const tagPattern = /^v\d+\.\d+\.\d+$/
export const compareReleaseVersions = (a, b) => a.localeCompare(b, 'en', { numeric: true })
const isSha = value => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value)
const isPullUrl = url => typeof url === 'string' && /^https:\/\/github\.com\/fortresspower\/cmsandbox\/pull\/[1-9]\d*$/.test(url)
const verifiedPull = pull => isPullUrl(pull.url) && isSha(pull.mergeSha) && pull.state === 'merged' && pull.freshness === 'fresh'
const publicationRunsPath = tag => `repos/${tagRepository}/actions/workflows/release-production.yml/runs?event=push&branch=${encodeURIComponent(tag)}&per_page=100`

function parseWorkflowRuns(body, workflowPath, { exactTotal = false, expectedEvent = null, expectedBranch = null } = {}) {
  if (!body || !Number.isInteger(body.total_count) || !Array.isArray(body.workflow_runs) ||
      body.workflow_runs.length > 100 || (exactTotal && body.total_count !== body.workflow_runs.length)) {
    throw new GitHubReadError('workflow run response is unavailable')
  }
  const runs = body.workflow_runs.map(run => {
    if (!Number.isSafeInteger(run?.id) || run.id < 1 || typeof run.path !== 'string' ||
        run.path.split('@')[0] !== workflowPath || typeof run.event !== 'string' ||
        (expectedEvent && run.event !== expectedEvent) ||
        !(run.head_branch === null || typeof run.head_branch === 'string') ||
        (expectedBranch && run.head_branch !== expectedBranch) ||
        !isSha(run.head_sha) || typeof run.status !== 'string' ||
        !(run.conclusion === null || typeof run.conclusion === 'string') ||
        !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 ||
        (run.run_started_at != null && (typeof run.run_started_at !== 'string' || !Number.isFinite(Date.parse(run.run_started_at)))) ||
        !Number.isFinite(Date.parse(run.created_at)) || !Number.isFinite(Date.parse(run.updated_at))) {
      throw new GitHubReadError('workflow run response is unreadable')
    }
    return {
      id: run.id,
      event: run.event,
      headBranch: run.head_branch,
      sha: run.head_sha,
      displayTitle: typeof run.display_title === 'string' ? run.display_title : null,
      name: typeof run.name === 'string' ? run.name : null,
      status: run.status,
      conclusion: run.conclusion,
      runAttempt: run.run_attempt,
      createdAt: run.created_at,
      attemptStartMs: Math.max(Date.parse(run.created_at), Date.parse(run.run_started_at ?? run.created_at)),
      updatedAt: run.updated_at,
    }
  })
  return { totalCount: body.total_count, runs }
}

const compareAttempts = (a, b) => a.attemptStartMs - b.attemptStartMs ||
  Date.parse(a.updatedAt) - Date.parse(b.updatedAt) || a.id - b.id
const isTerminalRun = run => run.status === 'completed' && typeof run.conclusion === 'string' && run.conclusion.length > 0

function matchesTagToken(text, tag) {
  if (typeof text !== 'string') return false
  let index = text.indexOf(tag)
  while (index !== -1) {
    const before = index === 0 ? '' : text[index - 1]
    const after = index + tag.length === text.length ? '' : text[index + tag.length]
    if (!/[A-Za-z0-9._-]/.test(before) && !/[A-Za-z0-9._-]/.test(after)) return true
    index = text.indexOf(tag, index + 1)
  }
  return false
}

function matchesReleaseProductionRun(run, tag, sha, earliestDeployCreatedMs) {
  if (run.event === 'push') return run.headBranch === tag && run.sha === sha
  if (run.event !== 'workflow_run' && run.event !== 'workflow_dispatch') return false
  if (Date.parse(run.createdAt) < earliestDeployCreatedMs - 60_000) return false
  if (run.headBranch && tagPattern.test(run.headBranch) && run.headBranch !== tag) return false
  return run.headBranch === tag || matchesTagToken(run.displayTitle, tag) || matchesTagToken(run.name, tag)
}

function workflowResult(name, run) {
  return {
    name,
    conclusion: run.conclusion,
    run_attempt: run.runAttempt,
    run_url: `https://github.com/${tagRepository}/actions/runs/${run.id}`,
  }
}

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
  const deploymentCaches = new Map()
  const releaseProdRunCaches = []

  async function observeReleaseDeployment(target, journal, signal, productionPages) {
    if (!target || signal?.aborted) return
    const retryBusy = fn => retryJournalBusy(fn, { signal, tracker: journal?.busyTracker })
    if (await retryBusy(() => journal.hasEvent(releaseDeployedEventId(tagRepository, target.tag)))) {
      deploymentCaches.delete(target.tag)
      return
    }
    let cache = deploymentCaches.get(target.tag)
    if (!cache || cache.sha !== target.sha) {
      cache = { sha: target.sha, deployRunCaches: new Map() }
      deploymentCaches.set(target.tag, cache)
    }
    const { deployRunCaches } = cache
    try {
      const deployRuns = []
      const matchingDeployRuns = []
      for (const workflow of releaseDeployWorkflows) {
        if (signal?.aborted) return
        const filename = workflow.path.split('/').at(-1)
        const endpoint = `repos/${tagRepository}/actions/workflows/${filename}/runs?event=push&branch=${encodeURIComponent(target.tag)}&per_page=100`
        const sampled = await reader.sample(endpoint, deployRunCaches.get(workflow.path),
          body => parseWorkflowRuns(body, workflow.path, { exactTotal: true, expectedEvent: 'push', expectedBranch: target.tag }).runs,
          signal)
        deployRunCaches.set(workflow.path, sampled)
        const matching = sampled.value.filter(run => run.sha === target.sha).sort(compareAttempts)
        if (!matching.length || matching.some(run => !isTerminalRun(run))) return
        matchingDeployRuns.push(...matching)
        deployRuns.push({ name: workflow.name, run: matching.at(-1) })
      }

      const earliestDeployCreatedMs = Math.min(...matchingDeployRuns.map(run => Date.parse(run.createdAt)))
      const lastDeployCompletedMs = Math.max(...matchingDeployRuns.map(run => Date.parse(run.updatedAt)))

      const matchedProdRuns = []
      for (let page = 1; page <= releaseProductionMaxPages; page++) {
        if (signal?.aborted) return
        const endpoint = `repos/${tagRepository}/actions/workflows/release-production.yml/runs?per_page=100&page=${page}`
        productionPages[page - 1] ??= reader.sample(endpoint, releaseProdRunCaches[page - 1],
          body => parseWorkflowRuns(body, releaseRecordWorkflow.path), signal)
        const sampled = await productionPages[page - 1]
        releaseProdRunCaches[page - 1] = sampled
        const { totalCount, runs } = sampled.value
        for (const run of runs) {
          if (matchesReleaseProductionRun(run, target.tag, target.sha, earliestDeployCreatedMs)) {
            matchedProdRuns.push(run)
          }
        }
        if ((page - 1) * 100 + runs.length === totalCount ||
            runs.some(run => Date.parse(run.createdAt) < earliestDeployCreatedMs - 60_000)) {
          break
        }
        if (runs.length < 100 || page === releaseProductionMaxPages) return
      }
      if (signal?.aborted || !matchedProdRuns.length) return
      if (matchedProdRuns.some(run => !isTerminalRun(run))) return
      const latestProd = matchedProdRuns.sort(compareAttempts).at(-1)
      if (latestProd.attemptStartMs < lastDeployCompletedMs ||
          (latestProd.attemptStartMs === lastDeployCompletedMs && latestProd.event === 'push' && latestProd.runAttempt === 1)) return

      const workflows = [
        workflowResult(releaseRecordWorkflow.name, latestProd),
        ...deployRuns.map(({ name, run }) => workflowResult(name, run)),
      ]
      const outcome = workflows.every(workflow => workflow.conclusion === 'success')
        ? 'succeeded'
        : deployRuns.some(({ run }) => run.conclusion === 'success') ? 'partial_failure' : 'failed'
      await retryBusy(() => journal.recordReleaseDeployed({
        tag: target.tag,
        sha: target.sha,
        outcome,
        workflows,
        observedAt: now().toISOString(),
      }))
      deploymentCaches.delete(target.tag)
    } catch (error) {
      if (signal?.aborted || error instanceof GitHubReadError || error instanceof SyntaxError || error?.name === 'AbortError') return
      throw error
    }
  }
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
    const retryBusy = fn => retryJournalBusy(fn, { signal, tracker: journal?.busyTracker })
    const stateObservedAt = () =>
      new Date(Math.max(now().getTime(), Date.parse(stateStartedAt) + Number(invalidated))).toISOString()
    async function recordConflict({ tag, sha }, conflictingSha, workflowRunId) {
      const observedAt = stateObservedAt()
      await retryBusy(() => journal.recordReleaseTagConflict({ tag, sha, conflictingSha, workflowRunId, observedAt }, () => {
        const prior = journal.providerFields(releaseStateSource.source_id, releaseId)?.state
        if (prior?.tag !== tag || prior.status !== 'published') return
        recordReleaseState(journal, { startedAt: observedAt, observedAt, latest: null,
          reason: 'tag moved; exact release publication cannot be verified' }, { inTransaction: true })
        stateStartedAt = observedAt
        invalidated = true
      }))
    }
    async function recordCatalogConflicts(data) {
      for (const { version: tag, sourceSha } of catalogRefs(data)) {
        const sha = tags.get(tag)
        if (sha && sourceSha !== sha) await recordConflict({ tag, sha }, sourceSha)
      }
    }
    const accepted = await retryBusy(() => journal.recordReleaseTags({ startedAt, observedAt: inventoryAt, tags, reason },
      candidate => {
        latest = candidate?.missing === 0 ? candidate : null
        candidateKey = latest && `${latest.tag}/${latest.sha}`
        disputed = candidateKey && journal.hasReleaseTagConflict(candidateKey)
        if (!publishState) return
        const prior = journal.providerFields(releaseStateSource.source_id, releaseId)?.state
        const sameTag = latest && prior?.tag === latest.tag && prior.revision === latest.sha
        if (!disputed && latest && (!prior || sameTag)) return
        const why = disputed ? releaseTagConflictReason : reason ?? (!latest ? candidate ? 'highest version tag is unconfirmed missing' :
          'no current release version could be verified' : 'latest version tag changed')
        recordReleaseState(journal, { startedAt: inventoryAt, observedAt: inventoryAt, latest: null, reason: why }, { inTransaction: true })
        invalidated = true
      }))
    const target = await retryBusy(() => journal.nextReleaseTagEvidence(now().toISOString()))
    let healthy = accepted && !publishState
    let data
    if (publishState && latest) {
      data = await readRelease(latest.tag, signal, true)
      await recordCatalogConflicts(data)
      if (signal?.aborted) return
      if (conflictsWithInventory(data, latest)) {
        if (!disputed) {
          const observedAt = stateObservedAt()
          await retryBusy(() => journal.markReleaseTagConflict(candidateKey, () => recordReleaseState(journal, {
            startedAt: stateStartedAt, observedAt, latest: null, reason: releaseTagConflictReason,
          }, { inTransaction: true })))
          stateStartedAt = observedAt
          invalidated = true
          disputed = true
        }
        if (Date.parse(data.releaseSource.observedAt) < Date.parse(inventoryAt)) {
          data = await readRelease(latest.tag, signal, true, true)
          await recordCatalogConflicts(data)
        }
      }
      if (signal?.aborted) return
      if (disputed && exactRelease(data, latest)?.tagFreshness === 'fresh' &&
          !conflictsWithInventory(data, latest)) {
        await retryBusy(() => journal.clearReleaseTagConflict(candidateKey))
        disputed = false
      }
    }
    const enrichment = target ? await readRelease(target.tag, signal) : null
    if (accepted && target) await recordCatalogConflicts(enrichment)
    if (signal?.aborted) return
    if (publishState && latest && !disputed) {
      const movedInJournal = await retryBusy(() => journal.hasReleaseTagMoved(latest.tag))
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
        if (conflictingRun) await recordConflict(latest, conflictingRun.sha, conflictingRun.id)
        if (signal?.aborted) return
      }
      const observedAt = stateObservedAt()
      const movedAfter = await retryBusy(() => journal.hasReleaseTagMoved(latest.tag))
      const publication = verifyPublishedRevision(latest, data, observedAt, movedAfter, publishRuns, publishRunError)
      healthy = await retryBusy(() => recordReleaseState(journal, { startedAt: stateStartedAt, observedAt, latest, publication }))
    }
    if (accepted) {
      const deploymentTargets = await retryBusy(() => journal.pendingReleaseDeployments(inventoryAt))
      if (latest && !disputed &&
          !await retryBusy(() => journal.hasReleaseTagMoved(latest.tag)) &&
          !await retryBusy(() => journal.hasEvent(releaseDeployedEventId(tagRepository, latest.tag))) &&
          !deploymentTargets.some(entry => entry.tag === latest.tag)) {
        deploymentTargets.push(latest)
      }
      const activeTags = new Set(deploymentTargets.map(entry => entry.tag))
      for (const tag of deploymentCaches.keys()) {
        if (!activeTags.has(tag)) deploymentCaches.delete(tag)
      }
      const productionPages = []
      for (const candidate of deploymentTargets) {
        if (signal?.aborted) break
        await observeReleaseDeployment(candidate, journal, signal, productionPages)
      }
    }
    if (signal?.aborted) return
    if (!target) return healthy
    return finishEvidence(target, enrichment, signal, journal, healthy)
  }

  async function finishEvidence(target, data, signal, journal, healthy) {
    if (signal?.aborted) return
    const detail = releaseEvidence(data, target)
    const complete = detail && Object.values(detail).every(group => group.coverage === 'complete') &&
      detail.runs.items.length > 0 && detail.runs.items.every(run => run.status === 'completed')
    const observedAt = now()
    await retryJournalBusy(() => journal.recordReleaseTagEvidence(target, detail, observedAt.toISOString(),
      new Date(observedAt.getTime() + (complete ? 3600 : tagInterval) * 1000).toISOString()),
    { signal, tracker: journal?.busyTracker })
    return healthy
  }
}
