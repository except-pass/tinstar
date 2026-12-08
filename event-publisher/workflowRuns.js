import { GitHubReadError, repositoryPattern } from './github.js'
import { workflowCompletionTopic } from './ownerRouting.js'
import { recordStatePoll, subjectToken } from './state.js'

const workflowPath = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/
const shaPattern = /^[a-f0-9]{40}$/
const pageSize = 100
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

function completion(run, { id, attempt, path, updatedAt }, repository) {
  if (run.status !== 'completed') return null
  const { conclusion, head_sha: revision } = run
  if (typeof conclusion !== 'string' || !/^[a-z_]+$/.test(conclusion) ||
      typeof revision !== 'string' || !shaPattern.test(revision)) {
    throw new GitHubReadError('unverified workflow run response')
  }
  return {
    id: `${repository}:${id}:${attempt}`, topic: `tinstar.state.github.workflow.${subjectToken(repository)}.${id}.${attempt}`,
    state: { status: 'completed', conclusion, revision, runId: id, attempt },
    evidence: {
      source_reference: { repository, workflow: path, run_id: id, attempt, revision, updated_at: updatedAt },
      confidence_basis: 'native completed workflow run and exact attempt',
    },
  }
}

export function workflowRunObserver(workflow, reader, { now = () => new Date(), activeWaits = async () => [] } = {}) {
  const source = workflowRunSource(workflow)
  const { repository, path } = workflow
  const filename = path.split('/').at(-1)
  const endpoint = `repos/${repository}/actions`
  const token = subjectToken(repository)

  return async (journal, signal) => {
    const started = now()
    const startedAt = started.toISOString()
    const previous = journal.providerWatermark(source.source_id)
    const watermark = previous ? Date.parse(previous) - 1000 : -Infinity
    const samples = new Map()
    const attempts = new Map()
    const add = sample => { if (sample) samples.set(sample.id, sample) }
    const readAttempt = async (id, attempt) => {
      const key = `${id}.${attempt}`
      if (!attempts.has(key)) {
        attempts.set(key, (await reader.sample(`${endpoint}/runs/${id}/attempts/${attempt}`, undefined, run => {
          const ref = identity(run, repository)
          if (String(ref.id) !== String(id) || String(ref.attempt) !== String(attempt)) {
            throw new GitHubReadError('unverified workflow attempt response')
          }
          return ref.path === path ? completion(run, ref, repository) : null
        }, signal)).value)
      }
      return attempts.get(key)
    }

    let caughtUp = false, reason = null
    try {
      for (let page = 1; ; page++) {
        const { value: runs } = await reader.sample(
          `${endpoint}/workflows/${filename}/runs?per_page=${pageSize}&page=${page}`, undefined, body => {
            if (!Array.isArray(body?.workflow_runs) || body.workflow_runs.length > pageSize) {
              throw new GitHubReadError('unreadable workflow run page')
            }
            return body.workflow_runs
          }, signal)
        for (const run of runs) {
          const ref = identity(run, repository)
          if (ref.path !== path) throw new GitHubReadError('unverified workflow run response')
          const sample = completion(run, ref, repository)
          if (sample && (Date.parse(ref.updatedAt) >= watermark || !journal.providerEvidence(source.source_id, sample.id))) {
            add(sample)
          }
          for (let attempt = 1; attempt < ref.attempt; attempt++) {
            if (journal.providerEvidence(source.source_id, `${repository}:${ref.id}:${attempt}`)) continue
            add(await readAttempt(ref.id, attempt))
          }
        }
        if (runs.length < pageSize) break
      }
      caughtUp = true
    } catch (error) {
      reason = error instanceof GitHubReadError ? error.message : 'workflow run read unavailable'
    }
    try {
      for (const topic of await activeWaits(signal)) {
        const match = workflowCompletionTopic.exec(topic)
        if (match?.[1] !== token) continue
        try {
          add(await readAttempt(match[2], match[3]))
        } catch {
          reason ??= 'an active Jira workflow wait attempt could not be verified'
        }
      }
    } catch {
      reason ??= 'Jira workflow wait census unavailable'
    }
    if (signal?.aborted) return false
    return recordStatePoll(journal, source, { startedAt, observedAt: now().toISOString(),
      generatedAt: caughtUp ? startedAt : undefined, maxAgeMs: 3 * workflowInterval * 1000,
      samples: [...samples.values()], reason, partial: reason !== null })
  }
}
