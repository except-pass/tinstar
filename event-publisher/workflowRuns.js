import { GitHubReadError, repositoryPattern } from './github.js'
import { retryJournalBusy } from './journal.js'
import { workflowCompletionTopic, workflowToken, workflowSubjectPrefix } from './ownerRouting.js'
import { recordStatePoll } from './state.js'

const workflowPath = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/
const shaPattern = /^[a-f0-9]{40,64}$/i
const conclusionPattern = /^[a-z_]+$/
const pageSize = 100
const pagesPerTick = 2
const attemptsPerTick = 8
export const workflowInterval = 60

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
  return { id, attempt, updatedAt, path: run.path.split('@')[0] }
}

function completion(run, { id, attempt, updatedAt }, repository) {
  if (run.status !== 'completed') return null
  if (typeof run.conclusion !== 'string' || !conclusionPattern.test(run.conclusion)) {
    throw new GitHubReadError('unverified workflow run response')
  }
  return {
    id: `${repository}:${id}:${attempt}`,
    topic: `${workflowSubjectPrefix}.${workflowToken(repository)}.${id}.${attempt}`,
    state: { conclusion: run.conclusion },
    evidence: { updatedAt },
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
  return { latest, count: body.workflow_runs.length, total: body.total_count }
}

async function observeLatestOnBranch({ workflow, deployment, reader, journal, startedAt, now, signal }) {
  const { repository, path, latestOnBranch } = workflow
  const filename = path.split('/').at(-1)
  const route = `repos/${repository}/actions/workflows/${filename}/runs?branch=${encodeURIComponent(latestOnBranch)}&status=success&per_page=${pageSize}`
  let latest = null
  let reason = null
  try {
    // Older runs can finish a rerun after every run on an earlier page.
    for (let page = 1; ; page++) {
      if (signal?.aborted) return false
      const response = await reader.sample(`${route}&page=${page}`, deployment.cache[page - 1],
        body => parseLatestBranchRun(body, repository, path, latestOnBranch), signal)
      deployment.cache[page - 1] = response
      const { latest: candidate, count, total } = response.value
      if (candidate && (!latest || compareRuns(candidate, latest) > 0)) latest = candidate
      if (count < pageSize || page * pageSize >= total) {
        deployment.cache.length = page
        break
      }
    }
  } catch (error) {
    reason = error instanceof GitHubReadError ? error.message : 'workflow run read unavailable'
  }
  if (signal?.aborted) return false
  const prior = journal.providerEvidence(deployment.source.source_id, deployment.source.source_id)?.source_reference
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
  return retryJournalBusy(() => recordStatePoll(journal, deployment.source, {
    startedAt,
    observedAt: now().toISOString(),
    maxAgeMs: 3 * workflowInterval * 1000,
    samples,
    reason,
    partial: reason !== null,
    emptyHealthy: true,
  }, { fullRead: reason === null }), { signal, tracker: journal?.busyTracker })
}

export function workflowRunObserver(workflows, reader, { now = () => new Date(), activeWaits } = {}) {
  const configured = new Map()
  const repositories = new Map()
  for (const workflow of uniqueWorkflows(workflows)) {
    const source = workflowRunSource(workflow)
    const deployment = workflow.latestOnBranch ? {
      source: workflowDeploymentSource(workflow),
      topic: workflowDeploymentTopic(workflow),
      cache: [],
    } : null
    configured.set(source.source_id, { ...workflow, source, deployment })
    repositories.set(workflowToken(workflow.repository), workflow.repository)
  }

  return async (journal, signal) => {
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

    let activeReason = null
    try {
      for (const topic of new Set(await activeWaits(signal))) {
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
        } catch {
          activeReason = 'an active Jira workflow wait attempt could not be verified'
        }
      }
    } catch {
      activeReason = 'Jira workflow wait census unavailable'
    }

    let healthy = true
    for (const workflow of configured.values()) {
      const { repository, path, source, deployment } = workflow
      if (signal?.aborted) return false
      const sourceId = source.source_id
      const scan = await retryJournalBusy(() => journal.workflowScan(sourceId, startedAt), { signal, tracker: journal?.busyTracker })
      const watermark = journal.providerWatermark(sourceId)
      const samples = active.get(sourceId) ?? new Map()
      const add = sample => {
        if (!sample || Date.parse(sample.evidence.updatedAt) < Date.parse(scan.since) - 1000) return
        const seen = journal.providerEvidence(sourceId, sample.id)
        if (seen?.updatedAt === sample.evidence.updatedAt) return
        samples.set(sample.id, sample)
      }

      let { page } = scan
      const scanStarted = page === 1 ? startedAt : scan.started_at
      let caughtUp = false
      let reason = activeReason
      try {
        const filename = path.split('/').at(-1)
        for (let count = 0; count < pagesPerTick; count++, page++) {
          const { value: runs } = await reader.sample(
            `${endpoint(repository)}/workflows/${filename}/runs?per_page=${pageSize}&page=${page}`, undefined, body => {
              if (!Array.isArray(body?.workflow_runs) || body.workflow_runs.length > pageSize) {
                throw new GitHubReadError('unreadable workflow run page')
              }
              return body.workflow_runs.map(run => {
                const ref = identity(run, repository)
                if (ref.path !== path) throw new GitHubReadError('unverified workflow run response')
                return { ref, sample: completion(run, ref, repository) }
              })
            }, signal)
          for (const { ref, sample } of runs) {
            add(sample)
            if (ref.attempt > 1 && Date.parse(ref.updatedAt) >= Date.parse(scan.since) - 1000 &&
                (Date.parse(ref.updatedAt) >= Date.parse(watermark ?? scan.since) - 1000 ||
                  !sample || !journal.providerEvidence(sourceId, sample.id))) {
              await retryJournalBusy(
                () => journal.queueWorkflowAttempts(sourceId, ref.id, ref.attempt - 1),
                { signal, tracker: journal?.busyTracker },
              )
            }
          }
          if (runs.length < pageSize) {
            caughtUp = true
            break
          }
        }
      } catch (error) {
        reason ??= error instanceof GitHubReadError ? error.message : 'workflow run read unavailable'
      }

      const checked = []
      for (const { run_id: id, next_attempt: attempt } of journal.pendingWorkflowAttempts(sourceId, attemptsPerTick)) {
        if (signal?.aborted) return false
        let resolved = Boolean(journal.providerEvidence(sourceId, `${repository}:${id}:${attempt}`))
        if (!resolved) {
          try {
            const { ref, sample } = await readAttempt(repository, id, attempt)
            resolved = ref.path === path && sample !== null
            if (resolved) add(sample)
          } catch {
            reason ??= 'a historical workflow attempt could not be verified'
          }
        }
        checked.push({ id, attempt, resolved })
      }
      if (signal?.aborted) return false
      const accepted = await retryJournalBusy(
        () => recordStatePoll(journal, source, { startedAt, observedAt: now().toISOString(),
          generatedAt: caughtUp ? scanStarted : undefined, maxAgeMs: 3 * workflowInterval * 1000,
          samples: [...samples.values()], reason, partial: reason !== null, emptyHealthy: true },
        { fullRead: caughtUp && reason === null }),
        { signal, tracker: journal?.busyTracker },
      )
      await retryJournalBusy(
        () => journal.completeWorkflowScan(sourceId, scanStarted, caughtUp ? 1 : page, checked, startedAt),
        { signal, tracker: journal?.busyTracker },
      )
      healthy = accepted && healthy
      if (deployment) {
        if (signal?.aborted) return false
        const deployAccepted = await observeLatestOnBranch({ workflow, deployment, reader, journal, startedAt, now, signal })
        healthy = deployAccepted && healthy
      }
    }
    return healthy
  }
}
