import { GitHubReadError, repositoryPattern } from './github.js'
import { retryJournalBusy } from './journal.js'
import { workflowCompletionTopic, workflowScanTopic, workflowToken, workflowSubjectPrefix } from './ownerRouting.js'
import { recordStatePoll } from './state.js'

const workflowPath = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/
const shaPattern = /^[a-f0-9]{40,64}$/i
const conclusionPattern = /^[a-z_]+$/
const pageSize = 100
const pagesPerTick = 2
const attemptsPerTick = 8
// Retain at most 10,000 completions per workflow, even during a growing backlog.
const cachedPages = 100
const hour = 60 * 60_000
const rerunWindow = 31 * 24 * hour
export const workflowInterval = 60
export const workflowScanSource = {
  source_id: 'github:workflow-completion', provider: 'github', type: 'workflow-scan',
  home_path: null, mode: 'live', command: 'GitHub REST workflow runs and attempts',
  coverage: 'completion checks across configured workflows', maxAgeMs: 3 * workflowInterval * 1000,
}

function isBranchName(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value &&
    !/[\s\u0000-\u001f\u007f?#]/u.test(value)
}

export function workflowRunsConfig(raw = [], repositories = []) {
  if (!Array.isArray(repositories) || repositories.some(value => typeof value !== 'string' || !repositoryPattern.test(value))) {
    throw new GitHubReadError('github.workflowRepositories must list exact approved repositories')
  }
  const allowed = new Set(repositories.map(repository => repository.toLowerCase()))
  if (!Array.isArray(raw) || raw.some(entry => typeof entry?.repository !== 'string' ||
      !allowed.has(entry.repository.toLowerCase()) || typeof entry.path !== 'string' || !workflowPath.test(entry.path))) {
    throw new GitHubReadError('github.workflows must list exact workflow paths in approved github.workflowRepositories')
  }
  if (raw.some(entry => entry.latestOnBranch !== undefined && !isBranchName(entry.latestOnBranch))) {
    throw new GitHubReadError('github.workflows[].latestOnBranch must be a branch name string')
  }
  return uniqueWorkflows(raw)
}

function uniqueWorkflows(entries) {
  const workflows = new Map()
  for (const { repository, path, latestOnBranch } of entries) {
    const workflow = { repository: repository.toLowerCase(), path }
    if (latestOnBranch !== undefined) workflow.latestOnBranch = latestOnBranch
    const key = workflowRunSource(workflow).source_id
    const previous = workflows.get(key)
    if (previous && previous.latestOnBranch !== latestOnBranch) {
      throw new GitHubReadError('conflicting latestOnBranch settings for the same workflow')
    }
    workflows.set(key, workflow)
  }
  return [...workflows.values()]
}

export function workflowRunSource({ repository, path }) {
  return {
    source_id: `github:workflow:${repository}:${path}`, provider: 'github', type: 'workflow',
    home_path: null, mode: 'live', command: 'GitHub REST workflow runs and attempts',
    coverage: 'paged workflow completion catch-up and exact active Jira wait attempts',
  }
}

export function workflowDeploymentTopic({ repository, path, latestOnBranch }) {
  return [workflowSubjectPrefix, workflowToken(repository.toLowerCase()), workflowToken(path), workflowToken(latestOnBranch)].join('.')
}

export function workflowDeploymentSource(workflow) {
  return {
    source_id: `github:workflow-deployment:${workflowToken(workflowDeploymentTopic(workflow))}`,
    provider: 'github',
    type: 'workflow',
    home_path: null,
    mode: 'live',
    command: 'GitHub REST successful workflow runs on branch',
    coverage: 'latest successful workflow run on the configured branch',
  }
}

export function workflowRunSources(workflow) {
  return workflow.latestOnBranch ? [workflowRunSource(workflow), workflowDeploymentSource(workflow)] : [workflowRunSource(workflow)]
}

function identity(run, repository) {
  const { id, run_attempt: attempt, updated_at: updatedAt } = run ?? {}
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(attempt) || attempt < 1 ||
      run.repository?.full_name?.toLowerCase() !== repository || typeof run.path !== 'string' ||
      typeof run.status !== 'string' || !Number.isFinite(Date.parse(updatedAt))) {
    throw new GitHubReadError('unverified workflow run response')
  }
  const path = run.path.split('@')[0]
  // GitHub can return a workflow path as the name. Keep paths, refs and commit IDs out of display labels.
  const name = typeof run.name === 'string' ? run.name.trim() : ''
  const workflow = name && name !== run.head_branch && !/[/\\\p{Cc}]|[a-f0-9]{40}/iu.test(name)
    ? name
    : path.split('/').at(-1).replace(/\.ya?ml$/, '')
  return { id, attempt, updatedAt, path, workflow }
}

function completion(run, { id, attempt, updatedAt, workflow }, repository) {
  if (run.status !== 'completed') return null
  if (typeof run.conclusion !== 'string' || !conclusionPattern.test(run.conclusion)) {
    throw new GitHubReadError('unverified workflow run response')
  }
  return {
    id: `${repository}:${id}:${attempt}`,
    topic: `${workflowSubjectPrefix}.${workflowToken(repository)}.${id}.${attempt}`,
    state: { conclusion: run.conclusion },
    evidence: { updatedAt, source_reference: { workflow, repository } },
  }
}

function compareRuns(left, right) {
  return Date.parse(left.updatedAt) - Date.parse(right.updatedAt) ||
    left.id - right.id ||
    left.attempt - right.attempt
}

function parseLatestBranchRun(body, repository, path, branch) {
  if (!Array.isArray(body?.workflow_runs) || body.workflow_runs.length > pageSize) {
    throw new GitHubReadError('unreadable workflow run page')
  }
  let latest = null
  for (const run of body.workflow_runs) {
    const ref = identity(run, repository)
    if (ref.path !== path || run.head_branch !== branch) {
      throw new GitHubReadError('unverified workflow run response')
    }
    if (run.status !== 'completed' || run.conclusion !== 'success') continue
    if (typeof run.head_sha !== 'string' || !shaPattern.test(run.head_sha)) {
      throw new GitHubReadError('unverified workflow run response')
    }
    const candidate = { ...ref, conclusion: run.conclusion, headSha: run.head_sha }
    if (!latest || compareRuns(candidate, latest) > 0) latest = candidate
  }
  return {
    latest, total: body.total_count, ids: body.workflow_runs.map(run => run.id),
    newestCreated: Math.max(...body.workflow_runs.map(run => Date.parse(run.created_at))),
  }
}

async function observeLatestOnBranch({ workflow, deployment, reader, journal, startedAt, now, signal }) {
  const { repository, path, latestOnBranch } = workflow
  const filename = path.split('/').at(-1)
  const route = `repos/${repository}/actions/workflows/${filename}/runs?branch=${encodeURIComponent(latestOnBranch)}&status=success&per_page=${pageSize}`
  const start = Date.parse(startedAt)
  const full = !deployment.nextFull || start >= deployment.nextFull
  let firstIds
  let latest = null
  let reason = null
  try {
    // Older runs can finish a rerun after every run on an earlier page.
    for (let page = 1; ; page++) {
      if (signal?.aborted) return false
      const response = await reader.sample(`${route}&page=${page}`, deployment.cache[page - 1],
        body => parseLatestBranchRun(body, repository, path, latestOnBranch), signal)
      deployment.cache[page - 1] = response
      const { latest: candidate, ids, total, newestCreated } = response.value
      if (page === 1) firstIds = new Set(ids)
      if (candidate && (!latest || compareRuns(candidate, latest) > 0)) latest = candidate
      if (ids.length < pageSize || page * pageSize >= total || (full && newestCreated < start - rerunWindow)) {
        deployment.cache.length = page
        break
      }
      // A full page of unfamiliar runs may hide more new completions on the next page.
      if (!full && ids.some(id => deployment.firstIds.has(id))) {
        if (deployment.latest && (!latest || compareRuns(deployment.latest, latest) > 0)) latest = deployment.latest
        break
      }
    }
  } catch (error) {
    reason = error instanceof GitHubReadError ? error.message : 'workflow run read unavailable'
  }
  if (signal?.aborted) return false
  const prior = await retryJournalBusy(
    () => journal.providerEvidence(deployment.source.source_id, deployment.source.source_id)?.source_reference,
    { signal, tracker: journal?.busyTracker },
  )
  if (latest && prior && Number.isFinite(Date.parse(prior.updated_at)) &&
      Number.isSafeInteger(prior.workflow_run_id) && Number.isSafeInteger(prior.workflow_run_attempt) &&
      compareRuns(latest, { updatedAt: prior.updated_at, id: prior.workflow_run_id, attempt: prior.workflow_run_attempt }) < 0) {
    reason ??= 'latest successful workflow run predates prior observation'
    latest = null
  }
  const samples = latest && !reason ? [{
    id: deployment.source.source_id,
    topic: deployment.topic,
    state: {
      conclusion: latest.conclusion,
      revision: latest.headSha,
      runId: latest.id,
      attempt: latest.attempt,
      completedAt: latest.updatedAt,
    },
    evidence: {
      source_reference: {
        repository,
        workflow: latest.workflow,
        path,
        branch: latestOnBranch,
        workflow_run_id: latest.id,
        workflow_run_attempt: latest.attempt,
        head_sha: latest.headSha,
        updated_at: latest.updatedAt,
      },
      confidence_basis: 'latest successful GitHub Actions workflow run on the configured branch',
    },
  }] : []
  const accepted = await retryJournalBusy(() => recordStatePoll(journal, deployment.source, {
    startedAt,
    observedAt: now().toISOString(),
    maxAgeMs: 3 * workflowInterval * 1000,
    samples,
    reason,
    partial: reason !== null,
    emptyHealthy: true,
  }), { signal, tracker: journal?.busyTracker })
  if (accepted && !signal?.aborted) {
    deployment.firstIds = firstIds
    deployment.latest = latest
    if (full) deployment.nextFull = start + hour - (deployment.nextFull ? 0 : deployment.offset)
  }
  return accepted
}

export function workflowRunObserver(workflows, reader, { now = () => new Date(), activeWaits } = {}) {
  const configured = new Map()
  for (const workflow of uniqueWorkflows(workflows)) {
    const source = workflowRunSource(workflow)
    const deployment = workflow.latestOnBranch ? {
      source: workflowDeploymentSource(workflow),
      topic: workflowDeploymentTopic(workflow),
      cache: [],
      offset: (configured.size % 60) * 60_000,
    } : null
    configured.set(source.source_id, { ...workflow, source, deployment, pages: [] })
  }

  return async (journal, signal, ready) => {
    const retryBusy = fn => retryJournalBusy(fn, { signal, tracker: journal?.busyTracker })
    const isReady = source => !ready || ready.has(source.source_id)
    const repositories = new Map()
    for (const { source, repository } of configured.values()) {
      if (isReady(source)) repositories.set(workflowToken(repository), repository)
    }
    const startedAt = now().toISOString()
    const attempts = new Map()
    const active = new Map()
    const endpoint = repository => `repos/${repository}/actions`
    const readAttempt = (repository, id, attempt) => {
      const key = `${repository}:${id}:${attempt}`
      if (!attempts.has(key)) {
        attempts.set(key, reader.sample(`${endpoint(repository)}/runs/${id}/attempts/${attempt}`, undefined, run => {
          const ref = identity(run, repository)
          if (String(ref.id) !== String(id) || String(ref.attempt) !== String(attempt)) {
            throw new GitHubReadError('unverified workflow attempt response')
          }
          return { ref, sample: completion(run, ref, repository) }
        }, signal).then(result => result.value))
      }
      return attempts.get(key)
    }

    let rateLimited = false
    const noteReadFailure = error => {
      // A later deployment read shares the quota but is not part of this scan.
      if (error instanceof GitHubReadError && error.message === reader.deferred?.()) rateLimited = true
    }
    let activeReason = null
    try {
      for (const topic of new Set(repositories.size ? await activeWaits(signal) : [])) {
        const match = workflowCompletionTopic.exec(topic)
        const repository = match && repositories.get(match[1])
        if (!repository) continue
        try {
          const { ref, sample } = await readAttempt(repository, match[2], match[3])
          const { source_id: sourceId } = workflowRunSource({ repository, path: ref.path })
          if (sample && configured.has(sourceId)) {
            if (!active.has(sourceId)) active.set(sourceId, new Map())
            active.get(sourceId).set(sample.id, sample)
          }
        } catch (error) {
          noteReadFailure(error)
          activeReason = 'an active Jira workflow wait attempt could not be verified'
        }
      }
    } catch {
      activeReason = 'Jira workflow wait census unavailable'
    }

    const observeRuns = async ({ repository, path, source, pages }) => {
      const sourceId = source.source_id
      const scan = await retryBusy(() => journal.workflowScan(sourceId, startedAt))
      const watermark = await retryBusy(() => journal.providerWatermark(sourceId))
      const samples = active.get(sourceId) ?? new Map()
      const add = async sample => {
        if (!sample || Date.parse(sample.evidence.updatedAt) < Date.parse(scan.since) - 1000) return
        const seen = await retryBusy(() => journal.providerEvidence(sourceId, sample.id))
        if (seen?.updatedAt !== sample.evidence.updatedAt) samples.set(sample.id, sample)
        return seen
      }

      let next = scan.page
      const due = next > 1 || !watermark || Date.parse(startedAt) - Date.parse(scan.started_at) >= hour
      const scanStarted = due && next === 1 ? startedAt : scan.started_at
      let remaining = due ? pagesPerTick : 0
      const known = new Set(pages[0]?.value.map(run => run.ref.id))
      let first
      let catchingUp = true
      let caughtUp = false
      let reason = activeReason
      const filename = path.split('/').at(-1)
      // Follow new runs from the head independently of the journaled hourly sweep.
      for (let page = 1; catchingUp || remaining; page = catchingUp ? page + 1 : next) {
        if (signal?.aborted) return false
        const previous = pages[page - 1]
        let runs
        try {
          const response = await reader.sample(
            `${endpoint(repository)}/workflows/${filename}/runs?per_page=${pageSize}&page=${page}`, previous, body => {
              if (!Array.isArray(body?.workflow_runs) || body.workflow_runs.length > pageSize) {
                throw new GitHubReadError('unreadable workflow run page')
              }
              return body.workflow_runs.map(run => {
                const ref = identity(run, repository)
                if (ref.path !== path) throw new GitHubReadError('unverified workflow run response')
                return { ref, sample: completion(run, ref, repository), created: Date.parse(run.created_at) }
              })
            }, signal)
          if (page === 1) first = response
          else if (page <= cachedPages) pages[page - 1] = response
          runs = response.value
        } catch (error) {
          noteReadFailure(error)
          reason ??= error instanceof GitHubReadError ? error.message : 'workflow run read unavailable'
          break
        }
        for (const { ref, sample } of runs) {
          const seen = await add(sample)
          if (ref.attempt > 1 && Date.parse(ref.updatedAt) >= Date.parse(scan.since) - 1000 &&
              (Date.parse(ref.updatedAt) >= Date.parse(watermark ?? scan.since) - 1000 || !seen)) {
            await retryBusy(() => journal.queueWorkflowAttempts(sourceId, ref.id, ref.attempt - 1))
          }
        }
        catchingUp = catchingUp && pages[0] !== undefined && runs.length === pageSize &&
          !runs.some(run => known.has(run.ref.id))
        if (remaining && page === next) {
          remaining--
          next++
          if (runs.length < pageSize || runs.every(run => run.created < Date.parse(scanStarted) - rerunWindow)) {
            pages.length = Math.min(page, cachedPages)
            caughtUp = true
            remaining = 0
          }
        }
      }

      const checked = []
      for (const { run_id: id, next_attempt: attempt } of await retryBusy(() => journal.pendingWorkflowAttempts(sourceId, attemptsPerTick))) {
        if (signal?.aborted) return false
        let resolved = Boolean(await retryBusy(() => journal.providerEvidence(sourceId, `${repository}:${id}:${attempt}`)))
        if (!resolved) {
          let result
          try {
            result = await readAttempt(repository, id, attempt)
          } catch (error) {
            noteReadFailure(error)
            reason ??= 'a historical workflow attempt could not be verified'
          }
          resolved = result?.ref.path === path && result.sample !== null
          if (resolved) await add(result.sample)
        }
        checked.push({ id, attempt, resolved })
      }
      if (signal?.aborted) return false
      const accepted = await retryBusy(() => recordStatePoll(journal, source, {
        startedAt, observedAt: now().toISOString(), generatedAt: caughtUp ? scanStarted : undefined,
        maxAgeMs: 3 * workflowInterval * 1000, samples: [...samples.values()], reason, partial: reason !== null, emptyHealthy: true,
      }))
      await retryBusy(() => journal.completeWorkflowScan(sourceId, first ? scanStarted : scan.started_at, caughtUp ? 1 : next, checked, startedAt))
      // Keep the old overlap boundary if a burst was interrupted before a familiar run.
      if (!catchingUp) pages[0] = first
      return accepted
    }

    let checked = 0
    let successful = 0
    let healthy = true
    for (const workflow of configured.values()) {
      if (signal?.aborted) return false
      if (isReady(workflow.source)) {
        checked++
        if (await observeRuns(workflow)) successful++
        else healthy = false
      }
      const { deployment } = workflow
      if (deployment && isReady(deployment.source)) {
        if (signal?.aborted) return false
        const deployAccepted = await observeLatestOnBranch({ workflow, deployment, reader, journal, startedAt, now, signal })
        healthy = deployAccepted && healthy
      }
    }
    if (checked && !signal?.aborted) {
      const health = successful === configured.size ? 'ok' : successful ? 'partial' : 'unavailable'
      const reason = health === 'ok' ? null
        : rateLimited ? 'GitHub rate limit delayed CI checks'
          : checked < configured.size ? 'Some CI checks were deferred'
            : 'Could not read all CI runs'
      await retryBusy(() => journal.recordWorkflowHealth(workflowScanSource, workflowScanTopic,
        now().toISOString(), health, reason))
    }
    return healthy
  }
}
