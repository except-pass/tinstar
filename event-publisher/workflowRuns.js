import { GitHubReadError, repositoryPattern } from './github.js'
import { workflowCompletionTopic, workflowRepositoryToken, workflowSubjectPrefix } from './ownerRouting.js'
import { recordStatePoll } from './state.js'

const workflowPath = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/
const pageSize = 100
const pagesPerTick = 2
const attemptsPerTick = 8
export const workflowInterval = 60

export function workflowRunsConfig(raw = [], repositories = []) {
  if (!Array.isArray(repositories) || repositories.some(value => typeof value !== 'string' || !repositoryPattern.test(value))) {
    throw new GitHubReadError('github.workflowRepositories must list exact approved repositories')
  }
  const allowed = new Set(repositories.map(repository => repository.toLowerCase()))
  if (!Array.isArray(raw) || raw.some(entry => typeof entry?.repository !== 'string' ||
      !allowed.has(entry.repository.toLowerCase()) || typeof entry.path !== 'string' || !workflowPath.test(entry.path))) {
    throw new GitHubReadError('github.workflows must list exact workflow paths in approved github.workflowRepositories')
  }
  const workflows = raw.map(({ repository, path }) => ({ repository: repository.toLowerCase(), path }))
  return [...new Map(workflows.map(workflow => [workflowRunSource(workflow).source_id, workflow])).values()]
}

export function workflowRunSource({ repository, path }) {
  return {
    source_id: `github:workflow:${repository}:${path}`, provider: 'github', type: 'workflow',
    home_path: null, mode: 'live', command: 'GitHub REST workflow runs and attempts',
    coverage: 'paged workflow completion catch-up and exact active Jira wait attempts',
  }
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
  if (typeof run.conclusion !== 'string' || !/^[a-z_]+$/.test(run.conclusion)) {
    throw new GitHubReadError('unverified workflow run response')
  }
  return {
    id: `${repository}:${id}:${attempt}`,
    topic: `${workflowSubjectPrefix}.${workflowRepositoryToken(repository)}.${id}.${attempt}`,
    state: { conclusion: run.conclusion },
    evidence: { updatedAt },
  }
}

export function workflowRunObserver(workflows, reader, { now = () => new Date(), activeWaits } = {}) {
  const configured = new Map()
  const repositories = new Map()
  for (const workflow of workflows) {
    const source = workflowRunSource(workflow)
    configured.set(source.source_id, { ...workflow, source })
    repositories.set(workflowRepositoryToken(workflow.repository), workflow.repository)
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
    for (const { repository, path, source } of configured.values()) {
      if (signal?.aborted) return false
      const sourceId = source.source_id
      const scan = journal.workflowScan(sourceId, startedAt)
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
              journal.queueWorkflowAttempts(sourceId, ref.id, ref.attempt - 1)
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
      const accepted = recordStatePoll(journal, source, { startedAt, observedAt: now().toISOString(),
        generatedAt: caughtUp ? scanStarted : undefined, maxAgeMs: 3 * workflowInterval * 1000,
        samples: [...samples.values()], reason, partial: reason !== null, emptyHealthy: true })
      for (const { id, attempt, resolved } of checked) journal.updateWorkflowAttempt(sourceId, id, attempt, startedAt, resolved)
      journal.saveWorkflowScan(sourceId, scanStarted, caughtUp ? 1 : page)
      healthy = accepted && healthy
    }
    return healthy
  }
}
